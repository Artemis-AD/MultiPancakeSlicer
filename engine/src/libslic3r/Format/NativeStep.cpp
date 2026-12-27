#include "NativeStep.hpp"
#include "../ClipperUtils.hpp"
#include "../ExtrusionEntity.hpp"
#include "../Nonplanar/HeightField.hpp"
#include "../Print.hpp"
#include "STEP.hpp"

#include <BRepAdaptor_Curve.hxx>
#include <BRepAdaptor_Surface.hxx>
#include <BRepAlgoAPI_Section.hxx>
#include <BRepBndLib.hxx>
#include <BRepBuilderAPI_Transform.hxx>
#include <BRepLProp_SLProps.hxx>
#include <BRepTools_WireExplorer.hxx>
#include <GCPnts_TangentialDeflection.hxx>
#include <IntCurvesFace_ShapeIntersector.hxx>
#include <ShapeAnalysis_FreeBounds.hxx>
#include <TopExp_Explorer.hxx>
#include <TopoDS.hxx>
#include <gp_Pln.hxx>
#include <tbb/parallel_for.h>
#include <tbb/enumerable_thread_specific.h>
#include <gp_Circ.hxx>
#include <atomic>
#include <map>
#include <mutex>
#include <sstream>

namespace Slic3r {
namespace {
std::mutex bindings_mutex;
std::map<const PrintObject *, NativeStep *> bindings;
std::atomic<bool> active{false};

constexpr double deflection = 0.0005;

struct Edge
{
    Vec2d a, b, center = Vec2d::Zero();
    double sweep = 0.;
};

struct Wire
{
    std::vector<Edge> edges;
    bool ccw;
};

struct Section
{
    ExPolygons polygons;
    std::vector<Wire> wires;
    size_t lines = 0, arcs = 0, sampled = 0;
};

Vec2d xy(const gp_Pnt &p) { return {p.X(), p.Y()}; }

Section section(const TopoDS_Shape &shape, double z)
{
    BRepAlgoAPI_Section cut(shape, gp_Pln(gp_Pnt(0, 0, z), gp::DZ()), false);
    cut.SetNonDestructive(true);
    cut.Build();
    if (!cut.IsDone())
        throw SlicingError("STEP plane intersection failed at Z " + std::to_string(z));

    using Shapes = NCollection_HSequence<TopoDS_Shape>;
    Handle(Shapes) edges = new Shapes;
    for (TopExp_Explorer it(cut.Shape(), TopAbs_EDGE); it.More(); it.Next())
        edges->Append(it.Current());
    Section out;
    if (edges->IsEmpty())
        return out;
    const auto wires = ShapeAnalysis_FreeBounds::ConnectEdgesToWires(edges, 1e-6, false);
    Polygons rings;
    int visited = 0;
    for (int i = 1; i <= wires->Length(); ++i) {
        Wire wire;
        Points points;
        bool analytic = true;
        for (BRepTools_WireExplorer it(TopoDS::Wire(wires->Value(i))); it.More(); it.Next()) {
            ++visited;
            const BRepAdaptor_Curve curve(it.Current());
            const bool reverse = it.Orientation() == TopAbs_REVERSED;
            const double a = reverse ? curve.LastParameter() : curve.FirstParameter();
            const double b = reverse ? curve.FirstParameter() : curve.LastParameter();
            Edge edge{xy(curve.Value(a)), xy(curve.Value(b))};
            auto add = [&](const Vec2d &p) {
                const Point q = Point::new_scale(p);
                if (points.empty() || points.back() != q)
                    points.push_back(q);
            };
            if (!wire.edges.empty() && (wire.edges.back().b - edge.a).norm() > 1e-5)
                throw SlicingError("Disconnected STEP edges at Z " + std::to_string(z));
            add(edge.a);
            if (curve.GetType() == GeomAbs_Circle) {
                const gp_Circ circle = curve.Circle();
                edge.center = xy(circle.Location());
                edge.sweep = (b - a) * (circle.Axis().Direction().Z() < 0 ? -1. : 1.);
                const double step = 2. * std::acos(std::max(0., 1. - deflection / circle.Radius()));
                const int n = std::max(3, int(std::ceil(std::abs(edge.sweep) / step)));
                for (int j = 1; j < n; ++j)
                    add(xy(curve.Value(a + (b - a) * j / n)));
                ++out.arcs;
            } else if (curve.GetType() == GeomAbs_Line) {
                ++out.lines;
            } else {
                GCPnts_TangentialDeflection samples(curve, 0.05, deflection, 3);
                for (int j = 2; j < samples.NbPoints(); ++j)
                    add(xy(samples.Value(reverse ? samples.NbPoints() + 1 - j : j)));
                analytic = false;
                ++out.sampled;
            }
            wire.edges.push_back(edge);
        }
        if (wire.edges.empty() || (wire.edges.front().a - wire.edges.back().b).norm() > 1e-5)
            throw SlicingError("Open STEP section at Z " + std::to_string(z));
        if (points.size() > 1 && points.front() == points.back())
            points.pop_back();
        if (points.size() < 3)
            throw SlicingError("Degenerate STEP section at Z " + std::to_string(z));
        rings.emplace_back(std::move(points));
        wire.ccw = rings.back().is_counter_clockwise();
        if (analytic)
            out.wires.push_back(std::move(wire));
    }
    if (visited != edges->Length())
        throw SlicingError("Incomplete STEP section at Z " + std::to_string(z));
    out.polygons = union_ex(rings, pftEvenOdd);
    return out;
}
}

struct NativeStep::Data
{
    const PrintObject *object = nullptr;
    TopoDS_Shape solid;
    std::map<float, Section> sections;
    bool guide = false;
    double height = 0.;
    tbb::enumerable_thread_specific<std::unique_ptr<IntCurvesFace_ShapeIntersector>> rays;
    std::atomic<size_t> normals{0}, wall_arcs{0}, wall_lines{0};
};

NativeStep::NativeStep(Model &model, const std::string &path, bool mesh_guide, double linear, double angular)
    : data(std::make_unique<Data>())
{
    try {
        Step source(path);
        if (source.load() != Step::Step_Status::LOAD_SUCCESS || source.solids().size() != 1)
            throw SlicingError("Native STEP needs one solid.");
        TopExp_Explorer solids(source.solids().front().solid, TopAbs_SOLID);
        if (!solids.More())
            throw SlicingError("Native STEP needs a closed solid.");
        data->solid = solids.Current();
        solids.Next();
        if (solids.More())
            throw SlicingError("Native STEP needs one solid.");
        Bnd_Box box;
        BRepBndLib::AddOptimal(data->solid, box, false, false);
        const gp_Pnt lo = box.CornerMin(), hi = box.CornerMax();
        data->height = hi.Z() - lo.Z();
        data->guide = mesh_guide;
        if (mesh_guide) {
            bool cancel = false;
            if (source.mesh(&model, cancel, false, linear, angular) != Step::Step_Status::MESH_SUCCESS)
                throw SlicingError("Could not build the STEP guide mesh.");
        } else {
            TriangleMesh bounds = make_cube(hi.X() - lo.X(), hi.Y() - lo.Y(), data->height);
            bounds.translate(lo.X(), lo.Y(), lo.Z());
            model.add_object(boost::filesystem::path(path).filename().string().c_str(), path.c_str(), std::move(bounds));
        }
        model.add_default_instances();
    } catch (const Standard_Failure &failure) {
        throw SlicingError(std::string("STEP import failed: ") + failure.GetMessageString());
    }
}

void NativeStep::bind(Print &print)
{
    if (print.objects().size() != 1 || print.get_object(0)->model_object()->volumes.size() != 1)
        throw SlicingError("Native STEP needs one volume.");
    const PrintObject *object = print.get_object(0);
    if (object->config().slicing_mode.value != SlicingMode::Regular || print.config().spiral_mode || print.config().belt_printer)
        throw SlicingError("Native STEP needs regular horizontal layers.");
    const ModelVolume &volume = *object->model_object()->volumes.front();
    const Transform3d transform = object->trafo_centered() * volume.get_matrix();
    if (!transform.linear().isIdentity())
        throw SlicingError("Native STEP needs the original orientation and scale.");
    const Vec3d shift = transform.translation() - volume.mesh().get_init_shift();
    gp_Trsf translation;
    translation.SetTranslation(gp_Vec(shift.x(), shift.y(), shift.z()));
    data->solid = BRepBuilderAPI_Transform(data->solid, translation, false).Shape();
    std::lock_guard<std::mutex> lock(bindings_mutex);
    data->object = object;
    bindings.emplace(object, this);
    active = true;
}

NativeStep::~NativeStep()
{
    std::lock_guard<std::mutex> lock(bindings_mutex);
    bindings.erase(data->object);
    active = !bindings.empty();
}

NativeStep *NativeStep::find(const PrintObject *object)
{
    if (!active)
        return nullptr;
    std::lock_guard<std::mutex> lock(bindings_mutex);
    auto it = bindings.find(object);
    return it == bindings.end() ? nullptr : it->second;
}

std::vector<ExPolygons> NativeStep::slice(const std::vector<float> &zs, const std::function<void()> &cancel, bool keep_curves)
{
    std::vector<Section> layers(zs.size());
    tbb::parallel_for(size_t(0), zs.size(), [&](size_t i) {
        cancel();
        try {
            layers[i] = section(data->solid, zs[i]);
        } catch (const Standard_Failure &failure) {
            throw SlicingError(std::string("STEP section failed: ") + failure.GetMessageString());
        }
    });
    std::vector<ExPolygons> result(zs.size());
    for (size_t i = 0; i < zs.size(); ++i) {
        result[i] = std::move(layers[i].polygons);
        if (keep_curves)
            data->sections.insert_or_assign(zs[i], std::move(layers[i]));
    }
    return result;
}

std::string NativeStep::summary() const
{
    size_t lines = 0, arcs = 0, sampled = 0;
    for (const auto &[z, layer] : data->sections) {
        lines += layer.lines;
        arcs += layer.arcs;
        sampled += layer.sampled;
    }
    std::ostringstream out;
    out << "native_step layers " << data->sections.size() << " lines " << lines << " arcs " << arcs << " sampled " << sampled
        << " wall_lines " << data->wall_lines << " wall_arcs " << data->wall_arcs << " normals " << data->normals << " mesh_guide " << data->guide;
    return out.str();
}

bool NativeStep::top_at(double x, double y, double &z, Vec3d &normal)
{
    try {
        auto &ray = data->rays.local();
        if (!ray) {
            ray = std::make_unique<IntCurvesFace_ShapeIntersector>();
            ray->Load(data->solid, 1e-7);
        }
        ray->Perform(gp_Lin(gp_Pnt(x, y, data->height + 1.), gp_Dir(0, 0, -1)), 0., data->height + 2.);
        if (!ray->IsDone() || !ray->NbPnt())
            return false;
        const TopoDS_Face &face = ray->Face(1);
        BRepAdaptor_Surface surface(face);
        BRepLProp_SLProps props(surface, ray->UParameter(1), ray->VParameter(1), 1, 1e-9);
        if (!props.IsNormalDefined())
            return false;
        const gp_Dir n = props.Normal();
        normal = Vec3d(n.X(), n.Y(), n.Z()) * (face.Orientation() == TopAbs_REVERSED ? -1. : 1.);
        z = ray->Pnt(1).Z();
        ++data->normals;
        return true;
    } catch (const Standard_Failure &failure) {
        throw SlicingError(std::string("STEP surface query failed: ") + failure.GetMessageString());
    }
}

Nonplanar::HeightField NativeStep::top_surface(const Nonplanar::HeightField &grid, double z_offset, const std::function<void()> &cancel)
{
    Nonplanar::HeightField top = grid;
    tbb::parallel_for(0, top.ny(), [&](int iy) {
        cancel();
        for (int ix = 0; ix < top.nx(); ++ix) {
            const Vec2d p = top.node(ix, iy);
            Vec3d n;
            double z;
            top.at(ix, iy) = top_at(p.x(), p.y(), z, n) && n.z() > 0.05 ? float(z + z_offset) : Nonplanar::HeightField::NoData;
        }
    });
    return top;
}
}
