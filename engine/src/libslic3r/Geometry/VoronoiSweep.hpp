// Copyright Andrii Sydorchuk 2010-2012.
// Distributed under the Boost Software License, Version 1.0.

#ifndef slic3r_Geometry_VoronoiSweep_hpp_
#define slic3r_Geometry_VoronoiSweep_hpp_

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <iterator>
#include <map>
#include <memory>
#include <new>
#include <queue>
#include <utility>
#include <vector>

#include "VoronoiSketch.hpp"
#include "VoronoiTraits.hpp"

namespace Slic3r::Geometry {

class NodePool
{
public:
    NodePool() = default;
    NodePool(const NodePool&) = delete;
    NodePool& operator=(const NodePool&) = delete;

    void* take(size_t size)
    {
        if (m_size == 0)
            m_size = std::max(size, sizeof(Free));
        if (size > m_size)
            return ::operator new(size);
        if (m_free != nullptr)
            return std::exchange(m_free, m_free->next);
        if (m_left == 0) {
            m_left = m_blocks.empty() ? 32 : 512;
            m_next = static_cast<std::byte*>(::operator new(m_left * m_size));
            m_blocks.emplace_back(m_next);
        }
        --m_left;
        return std::exchange(m_next, m_next + m_size);
    }

    void give(void *node, size_t size)
    {
        if (size > m_size)
            ::operator delete(node);
        else
            m_free = new (node) Free{ m_free };
    }

private:
    struct Free { Free *next; };
    struct Release { void operator()(std::byte *block) const { ::operator delete(block); } };

    std::vector<std::unique_ptr<std::byte, Release>> m_blocks;
    std::byte                                       *m_next = nullptr;
    Free                                            *m_free = nullptr;
    size_t                                           m_size = 0, m_left = 0;
};

template<typename T> struct PoolAllocator
{
    using value_type = T;

    NodePool *pool;

    explicit PoolAllocator(NodePool &pool) : pool(&pool) {}
    template<typename U> PoolAllocator(const PoolAllocator<U> &other) : pool(other.pool) {}

    T*   allocate(size_t count) { return static_cast<T*>(pool->take(count * sizeof(T))); }
    void deallocate(T *node, size_t count) { pool->give(node, count * sizeof(T)); }

    template<typename U> bool operator==(const PoolAllocator<U> &other) const { return pool == other.pool; }
    template<typename U> bool operator!=(const PoolAllocator<U> &other) const { return pool != other.pool; }
};

class SweepSites
{
public:
    using Ref = uint32_t;

    static size_t index(Ref ref) { return ref >> 2; }
    static bool   is_segment(Ref ref) { return (ref & 2) != 0; }
    static bool   is_inverse(Ref ref) { return (ref & 1) != 0; }
    static Ref    inverse(Ref ref) { return ref ^ 1; }
    static double side(Ref ref) { return is_inverse(ref) ? -1. : 1.; }

    void assign(const std::vector<VoronoiSite> &sites)
    {
        m_table.clear();
        m_table.reserve(sites.size());
        for (const VoronoiSite &site : sites)
            m_table.push_back(sweep_site(site.x0(), site.y0(), site.x1(), site.y1()));
    }

    Ref              ref(size_t index) const { return Ref(index << 2) | (m_table[index].dx != 0 || m_table[index].dy != 0 ? 2 : 0); }
    const SweepSite& operator[](Ref ref) const { return m_table[index(ref)]; }
    bool             is_vertical(Ref ref) const { return (*this)[ref].dx == 0; }

    int32_t start_y(Ref ref) const { return is_inverse(ref) ? (*this)[ref].y + (*this)[ref].dy : (*this)[ref].y; }
    int32_t end_y(Ref ref) const { return is_inverse(ref) ? (*this)[ref].y : (*this)[ref].y + (*this)[ref].dy; }

    struct Spot { int64_t x, y; };
    Spot low(Ref ref) const { return { (*this)[ref].x, (*this)[ref].y }; }
    Spot start(Ref ref) const { return is_inverse(ref) ? high(ref) : low(ref); }
    Spot end(Ref ref) const { return is_inverse(ref) ? low(ref) : high(ref); }

    static int64_t turn(const Spot &a, const Spot &b, const Spot &c) { return (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x); }
    int64_t        across(Ref line, const Spot &spot) const
    {
        const SweepSite &site = (*this)[line];
        const int64_t    out  = site.dx * (spot.y - site.y) - site.dy * (spot.x - site.x);
        return is_inverse(line) ? -out : out;
    }

private:
    Spot high(Ref ref) const { return { int64_t((*this)[ref].x) + (*this)[ref].dx, int64_t((*this)[ref].y) + (*this)[ref].dy }; }

    std::vector<SweepSite> m_table;
};

struct BeachKey { SweepSites::Ref left, right; };

class BeachOrder
{
public:
    using is_transparent = void;

    struct Arrival { SweepSites::Ref ref; };

    explicit BeachOrder(const SweepSites &sites) : m_sites(&sites) {}

    bool operator()(const BeachKey &key, const Arrival &arrival) const
    {
        const SweepSites &sites = *m_sites;
        const SweepSite  &added = sites[arrival.ref];
        if (sites[newest(key)].x < added.x)
            return this->reaches(key, sites.low(arrival.ref));
        return (*this)(key, BeachKey{ arrival.ref, arrival.ref });
    }

    bool operator()(const BeachKey &l, const BeachKey &r) const
    {
        const SweepSites &sites = *m_sites;
        const Ref         site1 = newest(l), site2 = newest(r);
        const int32_t     x1 = sites[site1].x, x2 = sites[site2].x;
        if (x1 < x2)
            return this->reaches(l, sites.low(site2));
        if (x1 > x2)
            return !this->reaches(r, sites.low(site1));
        const size_t index1 = SweepSites::index(site1), index2 = SweepSites::index(site2);
        if (index1 == index2)
            return this->height(l, true) < this->height(r, true);
        if (index1 < index2) {
            const std::pair<int32_t, int> y1 = this->height(l, false), y2 = this->height(r, true);
            return y1.first != y2.first ? y1.first < y2.first : !SweepSites::is_segment(site1) && y1.second < 0;
        }
        const std::pair<int32_t, int> y1 = this->height(l, true), y2 = this->height(r, false);
        return y1.first != y2.first ? y1.first < y2.first : SweepSites::is_segment(site2) || y2.second > 0;
    }

private:
    using Ref  = SweepSites::Ref;
    using Spot = SweepSites::Spot;

    static Ref newest(const BeachKey &key) { return SweepSites::index(key.left) > SweepSites::index(key.right) ? key.left : key.right; }

    std::pair<int32_t, int> height(const BeachKey &key, bool added) const
    {
        const size_t left = SweepSites::index(key.left), right = SweepSites::index(key.right);
        if (left == right)
            return { m_sites->start_y(key.left), 0 };
        if (left > right)
            return { !added && SweepSites::is_segment(key.left) && m_sites->is_vertical(key.left) ? m_sites->start_y(key.left) : m_sites->end_y(key.left), 1 };
        return { m_sites->start_y(key.right), -1 };
    }

    double point_arc(Ref ref, const Spot &spot) const
    {
        const SweepSite &site = (*m_sites)[ref];
        const double     dx = double(site.x - spot.x), dy = double(site.y - spot.y);
        return (dx * dx + dy * dy) / (2. * dx);
    }

    double segment_arc(Ref ref, const Spot &spot) const
    {
        const SweepSite &site = (*m_sites)[ref];
        return site.slope[ref & 1] * double(site.arc_x * (spot.y - site.y) - site.arc_y * (spot.x - site.x));
    }

    bool reaches(const BeachKey &key, const Spot &spot) const
    {
        const Ref left = key.left, right = key.right;
        if (SweepSites::is_segment(left)) {
            if (!SweepSites::is_segment(right))
                return this->reaches_past_segment(right, left, spot, true);
            if (SweepSites::index(left) == SweepSites::index(right))
                return m_sites->across(left, spot) > 0;
            return this->segment_arc(left, spot) < this->segment_arc(right, spot);
        }
        if (SweepSites::is_segment(right))
            return this->reaches_past_segment(left, right, spot, false);
        const SweepSite &l = (*m_sites)[left], &r = (*m_sites)[right];
        if (l.x > r.x) {
            if (spot.y <= l.y)
                return false;
        } else if (l.x < r.x) {
            if (spot.y >= r.y)
                return true;
        } else
            return int64_t(l.y) + r.y < spot.y * 2;
        return this->point_arc(left, spot) < this->point_arc(right, spot);
    }

    bool reaches_past_segment(Ref point, Ref segment, const Spot &spot, bool reversed) const
    {
        const SweepSite &focus = (*m_sites)[point], &line = (*m_sites)[segment];
        const bool       inverse = SweepSites::is_inverse(segment);
        if (m_sites->across(segment, spot) >= 0)
            return !inverse;
        const int64_t x = spot.x - focus.x, y = spot.y - focus.y;
        if (line.dx == 0) {
            if (y < 0 && !reversed)
                return false;
            if (y > 0 && reversed)
                return true;
        } else {
            const int64_t a = inverse ? -int64_t(line.dx) : line.dx, b = inverse ? -int64_t(line.dy) : line.dy;
            if (a * y - b * x > 0) {
                if (!inverse && reversed)
                    return true;
                if (inverse && !reversed)
                    return false;
            } else {
                const double dx = double(x), dy = double(y), l = double(a) * (dy + dx) * (dy - dx), r = (2. * double(b)) * dx * dy;
                using Ulps = boost::polygon::detail::ulp_comparison<double>;
                const typename Ulps::Result order = Ulps()(l, r, 4);
                if (order != Ulps::EQUAL && (order == Ulps::MORE) != reversed)
                    return reversed;
            }
        }
        return reversed != (this->point_arc(point, spot) < this->segment_arc(segment, spot));
    }

    const SweepSites *m_sites;
};

#ifdef PANCAKE_X86_ASM
extern "C" size_t pancake_queue_descend(void *entries, size_t count, size_t hole);
#endif

template<typename Diagram> class VoronoiSweep
{
    using Predicates = boost::polygon::detail::voronoi_predicates<VoronoiTraits>;
    using Point      = boost::polygon::detail::point_2d<boost::int32_t>;
    using Site       = VoronoiSite;
    using Ref        = SweepSites::Ref;
    using Circle     = VoronoiCircle;
    using Shape      = VoronoiCircle::Shape;
    using Maker      = VoronoiCircleMaker<Site, Circle>;
    using Formation  = typename Predicates::template lazy_circle_formation_functor<Site, Circle>;
    using Ulps       = boost::polygon::detail::ulp_comparison<double>;
    struct Event;
    struct Arc
    {
        Event *event;
        void  *edge;
    };
    using BeachLine = std::map<BeachKey, Arc, BeachOrder, PoolAllocator<std::pair<const BeachKey, Arc>>>;
    using Iterator  = typename BeachLine::iterator;
    using EndPoint  = std::pair<Point, Iterator>;

    struct Event
    {
        Circle   circle;
        Iterator node;
        Ref      sites[3];
        Shape    shape;
        uint8_t  index;
        bool     sketched, estimated, active;
    };

    struct Entry
    {
        int64_t key;
        Event  *event;
    };
    static_assert(sizeof(Entry) == 16 && offsetof(Entry, key) == 0);

    struct LaterEndPoint
    {
        bool operator()(const EndPoint &l, const EndPoint &r) const { return typename Predicates::template point_comparison_predicate<Point>()(r.first, l.first); }
    };

    static constexpr double  key_scale = 128.;
    static constexpr int64_t key_limit = int64_t(1) << 60, key_margin = 4;
    static constexpr double  sketch_limit = 0.5 / key_scale;
    static constexpr int     ulps = 64;

public:
    explicit VoronoiSweep(Diagram &diagram) : m_diagram(diagram) {}

    void reserve(size_t segments) { m_inserted.reserve(3 * segments); }

    static bool fits(const Point &point) { return Circles::fits(point); }

    void insert_segment(const Point &from, const Point &to)
    {
        using namespace boost::polygon;
        const auto add = [this](Site site, SourceCategory category) { m_inserted.push_back(site.initial_index(m_segments).source_category(category)); };
        add(Site(from), SOURCE_CATEGORY_SEGMENT_START_POINT);
        add(Site(to), SOURCE_CATEGORY_SEGMENT_END_POINT);
        if (typename Predicates::template point_comparison_predicate<Point>()(from, to))
            add(Site(from, to), SOURCE_CATEGORY_INITIAL_SEGMENT);
        else
            add(Site(to, from), SOURCE_CATEGORY_REVERSE_SEGMENT);
        ++m_segments;
    }

    void construct()
    {
        m_diagram._reserve(m_inserted.size());
        this->sort_sites();
        m_table.assign(m_sites);
        this->start_beach_line();
        while (!m_queue.empty() || m_next_site < m_sites.size()) {
            if (m_queue.empty() || (m_next_site < m_sites.size() && this->site_comes_first()))
                this->process_sites();
            else
                this->process_circle();
            while (!m_queue.empty() && !m_queue.front().event->active)
                this->drop_first_circle();
        }
        m_diagram._build();
    }

private:
    const Site& site(Ref ref) const { return m_sites[SweepSites::index(ref)]; }

    Site directed(Ref ref) const
    {
        Site out = this->site(ref);
        if (SweepSites::is_inverse(ref))
            out.inverse();
        return out;
    }

    void sort_sites()
    {
        struct Place
        {
            int32_t  x;
            uint32_t index;
        };
        std::vector<Place> places;
        places.reserve(m_inserted.size());
        for (size_t i = 0; i < m_inserted.size(); ++i)
            places.push_back({ m_inserted[i].x0(), uint32_t(i) });
        std::sort(places.begin(), places.end(), [this](const Place &l, const Place &r) { return l.x != r.x ? l.x < r.x : m_event_order(m_inserted[l.index], m_inserted[r.index]); });
        m_sites.reserve(m_inserted.size());
        for (const Place &place : places)
            if (const Site &site = m_inserted[place.index]; m_sites.empty() || m_sites.back() != site)
                m_sites.push_back(Site(site).sorted_index(m_sites.size()));
    }

    void start_beach_line()
    {
        if (m_sites.empty())
            return;
        if (m_sites.size() == 1) {
            m_diagram._process_single_site(m_sites.front());
            ++m_next_site;
            return;
        }
        while (m_next_site < m_sites.size() && Predicates::is_vertical(m_sites[m_next_site].point0(), m_sites.front().point0()) &&
               Predicates::is_vertical(m_sites[m_next_site]))
            ++m_next_site;
        if (m_next_site == 1) {
            this->insert_arc(m_table.ref(0), m_table.ref(0), m_table.ref(1), m_beach_line.end());
            ++m_next_site;
        } else
            for (size_t i = 1; i < m_next_site; ++i)
                m_beach_line.insert(m_beach_line.end(), { BeachKey{ m_table.ref(i - 1), m_table.ref(i) }, Arc{ nullptr, m_diagram._insert_new_edge(m_sites[i - 1], m_sites[i]).first } });
    }

    bool site_comes_first()
    {
        const int32_t x     = m_sites[m_next_site].x0();
        const Entry  &first = m_queue.front();
        const int64_t gap   = first.key - int64_t(x) * int64_t(key_scale);
        if (!m_keys_unordered && (gap > key_margin || gap < -key_margin))
            return gap > 0;
        this->settle(*first.event, Circle::LowerX);
        return Ulps()(double(x), first.event->circle.lower_x(), ulps) == Ulps::LESS;
    }

    void process_sites()
    {
        Ref    site = m_table.ref(m_next_site);
        size_t last = m_next_site + 1;
        if (!SweepSites::is_segment(site)) {
            while (!m_end_points.empty() && m_end_points.top().first == m_sites[m_next_site].point0()) {
                const Iterator ended = m_end_points.top().second;
                m_end_points.pop();
                m_beach_line.erase(ended);
            }
        } else
            while (last < m_sites.size() && m_sites[last].is_segment() && m_sites[last].point0() == m_sites[m_next_site].point0())
                ++last;

        Iterator right = m_beach_line.lower_bound(BeachOrder::Arrival{ site });
        for (; m_next_site != last; ++m_next_site) {
            site          = m_table.ref(m_next_site);
            Iterator left = right;
            if (right == m_beach_line.end()) {
                --left;
                const Ref arc = left->first.right;
                right         = this->insert_arc(arc, arc, site, right);
                this->activate(left->first.left, left->first.right, site, right);
            } else if (right == m_beach_line.begin()) {
                const Ref arc = right->first.left;
                left          = this->insert_arc(arc, arc, site, right);
                if (SweepSites::is_segment(site))
                    site = SweepSites::inverse(site);
                this->activate(site, right->first.left, right->first.right, right);
                right = left;
            } else {
                const Ref arc2 = right->first.left, site3 = right->first.right;
                this->deactivate(right->second);
                --left;
                const Ref      arc1 = left->first.right, site1 = left->first.left;
                const Iterator added = this->insert_arc(arc1, arc2, site, right);
                this->activate(site1, arc1, site, added);
                if (SweepSites::is_segment(site))
                    site = SweepSites::inverse(site);
                this->activate(site, arc2, site3, right);
                right = added;
            }
        }
    }

    void process_circle()
    {
        Event *event = m_queue.front().event;
        this->settle(*event, Circle::CentreX | Circle::CentreY);
        Iterator first = event->node, last = first;
        Ref      site3 = first->first.right;
        void    *bisector2 = first->second.edge;
        --first;
        void     *bisector1 = first->second.edge;
        const Ref site1     = first->first.left;
        if (!SweepSites::is_segment(site1) && SweepSites::is_segment(site3)) {
            const SweepSites::Spot end = m_table.end(site3), corner = m_table.low(site1);
            if (end.x == corner.x && end.y == corner.y)
                site3 = SweepSites::inverse(site3);
        }
        const_cast<BeachKey&>(first->first).right = site3;
        first->second.edge = m_diagram._insert_new_edge(this->site(site1), this->site(site3), event->circle, bisector1, bisector2).first;
        m_beach_line.erase(last);
        last = first;
        this->drop_first_circle();
        if (first != m_beach_line.begin()) {
            this->deactivate(first->second);
            --first;
            this->activate(first->first.left, site1, site3, last);
        }
        ++last;
        if (last != m_beach_line.end()) {
            this->deactivate(last->second);
            this->activate(site1, site3, last->first.right, last);
        }
    }

    Iterator insert_arc(Ref arc1, Ref arc2, Ref site, Iterator position)
    {
        const bool                    segment = SweepSites::is_segment(site);
        const Ref                     back    = segment ? SweepSites::inverse(site) : site;
        const std::pair<void*, void*> edges   = m_diagram._insert_new_edge(this->site(arc2), this->site(site));
        position = m_beach_line.insert(position, { BeachKey{ back, arc2 }, Arc{ nullptr, edges.second } });
        if (segment) {
            position = m_beach_line.insert(position, { BeachKey{ site, back }, Arc{ nullptr, nullptr } });
            m_end_points.push({ this->site(site).point1(), position });
        }
        return m_beach_line.insert(position, { BeachKey{ arc1, site }, Arc{ nullptr, edges.first } });
    }

    bool circle_exists(Shape shape, Ref a, Ref b, Ref c, int index) const
    {
        const SweepSites &t = m_table;
        switch (shape) {
        case Shape::ThreePoints: return SweepSites::turn(t.low(a), t.low(b), t.low(c)) < 0;
        case Shape::TwoPointsAndSegment: {
            const SweepSites::Spot p = t.low(a), q = t.low(b), start = t.start(c), end = t.end(c);
            if (index == 2)
                return start.x != p.x || start.y != p.y || end.x != q.x || end.y != q.y;
            const bool right1 = SweepSites::turn(p, q, start) < 0, right2 = SweepSites::turn(p, q, end) < 0;
            if (index == 1 && p.x >= q.x)
                return right1;
            if (index == 3 && q.x >= p.x)
                return right2;
            return right1 || right2;
        }
        case Shape::PointAndTwoSegments:
            if (SweepSites::index(b) == SweepSites::index(c))
                return false;
            if (index == 2) {
                if (!SweepSites::is_inverse(b) && SweepSites::is_inverse(c))
                    return false;
                if (SweepSites::is_inverse(b) == SweepSites::is_inverse(c) && SweepSites::turn(t.start(b), t.low(a), t.end(c)) >= 0)
                    return false;
            }
            return true;
        case Shape::ThreeSegments: return SweepSites::index(a) != SweepSites::index(b) && SweepSites::index(b) != SweepSites::index(c);
        }
        return false;
    }

    bool sketch(const Event &event, Sketch &out) const
    {
        const SweepSite &a = m_table[event.sites[0]], &b = m_table[event.sites[1]], &c = m_table[event.sites[2]];
        const double     side_a = SweepSites::side(event.sites[0]), side_b = SweepSites::side(event.sites[1]), side_c = SweepSites::side(event.sites[2]);
        switch (event.shape) {
        case Shape::ThreePoints: return false;
        case Shape::TwoPointsAndSegment:
            if (!sketch_two_points_and_segment(a, b, c, side_c, event.index == 2, out))
                return false;
            break;
        case Shape::PointAndTwoSegments:
            if (!sketch_point_and_two_segments(a, b, side_b, c, side_c, event.index == 2, out))
                return false;
            break;
        case Shape::ThreeSegments:
            if (!sketch_three_segments(a, side_a, b, side_b, c, side_c, out))
                return false;
            break;
        }
        out.error += (std::abs(out.lower_x) + std::abs(out.y)) * (1. / double(uint64_t(1) << 45));
        return out.error <= sketch_limit;
    }

    void resolve(Event &event)
    {
        const Ref       *sites = event.sites;
        const SweepSite &a = m_table[sites[0]], &b = m_table[sites[1]], &c = m_table[sites[2]];
        Circle          &circle = event.circle;
        constexpr int    everything = Circle::CentreX | Circle::CentreY | Circle::LowerX;
        if (event.shape == Shape::PointAndTwoSegments) {
            const int64_t turn      = (int64_t(b.dx) * c.dy - int64_t(b.dy) * c.dx) * (SweepSites::is_inverse(sites[1]) != SweepSites::is_inverse(sites[2]) ? -1 : 1);
            const bool    at_corner = turn != 0 && m_table.across(sites[1], m_table.low(sites[0])) == 0 && m_table.across(sites[2], m_table.low(sites[0])) == 0;
            if ((event.estimated || at_corner) &&
                vague_point_and_two_segments(a, b, SweepSites::side(sites[1]), c, SweepSites::side(sites[2]), at_corner, at_corner ? double(a.x) : circle.x(),
                                             at_corner ? double(a.y) : circle.y(), at_corner ? double(a.x) : circle.lower_x())) {
                if (at_corner) {
                    const Circles::One factor(turn);
                    const double       x = Circles::multiply(factor, Circles::One(a.x)).value() / double(turn), y = Circles::multiply(factor, Circles::One(a.y)).value() / double(turn);
                    circle = Circle(x, y, x);
                } else
                    circle.pending = everything;
                return;
            }
        } else if (event.shape == Shape::ThreeSegments && event.estimated &&
                   vague_three_segments(a, SweepSites::side(sites[0]), b, SweepSites::side(sites[1]), c, SweepSites::side(sites[2]), circle.x(), circle.y(), circle.lower_x())) {
            circle.pending = everything;
            return;
        }
        const Site site1 = this->directed(sites[0]), site2 = this->directed(sites[1]), site3 = this->directed(sites[2]);
        switch (event.shape) {
        case Shape::ThreePoints: m_formation.ppp(site1, site2, site3, circle); break;
        case Shape::TwoPointsAndSegment: m_formation.pps(site1, site2, site3, event.index, circle); break;
        case Shape::PointAndTwoSegments: m_formation.pss(site1, site2, site3, event.index, circle); break;
        case Shape::ThreeSegments: m_formation.sss(site1, site2, site3, circle); break;
        }
    }

    void settle(Event &event, int parts)
    {
        Circle &circle = event.circle;
        if (event.sketched) {
            event.sketched = false;
            this->resolve(event);
        }
        const int wanted = circle.pending & parts;
        if (wanted == 0)
            return;
        circle.pending &= ~wanted;
        Maker::compute(event.shape, this->directed(event.sites[0]), this->directed(event.sites[1]), this->directed(event.sites[2]), event.index, circle,
                       (wanted & Circle::CentreX) != 0, (wanted & Circle::CentreY) != 0, (wanted & Circle::LowerX) != 0);
    }

    bool leaves_vertical_segment(Event &event, const Sketch *sketch)
    {
        for (const Ref ref : event.sites) {
            if (!SweepSites::is_segment(ref) || !m_table.is_vertical(ref))
                continue;
            const double low = double(m_table[ref].y), high = low + double(m_table[ref].dy);
            if (sketch != nullptr) {
                constexpr double margin = 2. * sketch_limit;
                if (sketch->y < low - margin || sketch->y > high + margin)
                    return true;
                if (sketch->y > low + margin && sketch->y < high - margin)
                    continue;
            }
            this->settle(event, Circle::CentreY);
            const double y = event.circle.y();
            if (Ulps()(y, low, ulps) == Ulps::LESS || Ulps()(y, high, ulps) == Ulps::MORE)
                return true;
        }
        return false;
    }

    void activate(Ref site1, Ref site2, Ref site3, Iterator node)
    {
        Event draft{ {}, node, { site1, site2, site3 }, Shape::ThreePoints, 0, true, false, true };
        const auto shape_as = [&draft](Shape shape, int index, Ref a, Ref b, Ref c) {
            draft.shape    = shape;
            draft.index    = uint8_t(index);
            draft.sites[0] = a;
            draft.sites[1] = b;
            draft.sites[2] = c;
        };
        switch ((SweepSites::is_segment(site1) ? 4 : 0) | (SweepSites::is_segment(site2) ? 2 : 0) | (SweepSites::is_segment(site3) ? 1 : 0)) {
        case 1: shape_as(Shape::TwoPointsAndSegment, 3, site1, site2, site3); break;
        case 2: shape_as(Shape::TwoPointsAndSegment, 2, site1, site3, site2); break;
        case 4: shape_as(Shape::TwoPointsAndSegment, 1, site2, site3, site1); break;
        case 3: shape_as(Shape::PointAndTwoSegments, 1, site1, site2, site3); break;
        case 5: shape_as(Shape::PointAndTwoSegments, 2, site2, site1, site3); break;
        case 6: shape_as(Shape::PointAndTwoSegments, 3, site3, site1, site2); break;
        case 7: shape_as(Shape::ThreeSegments, 0, site1, site2, site3); break;
        default: break;
        }
        if (!this->circle_exists(draft.shape, draft.sites[0], draft.sites[1], draft.sites[2], draft.index))
            return;
        Sketch       sketch;
        const bool   sketched = this->sketch(draft, sketch);
        if (sketched) {
            draft.estimated = true;
            draft.circle.x(sketch.x);
            draft.circle.y(sketch.y);
            draft.circle.lower_x(sketch.lower_x);
        }
        if (this->leaves_vertical_segment(draft, sketched ? &sketch : nullptr))
            return;
        if (!sketched)
            this->settle(draft, Circle::LowerX);
        const double lower_x = sketched ? sketch.lower_x : draft.circle.lower_x();
        if (lower_x != lower_x)
            m_keys_unordered = true;
        const double scaled = std::floor(lower_x * key_scale);
        const int64_t key = scaled < double(key_limit) ? scaled > -double(key_limit) ? int64_t(scaled) : -key_limit : key_limit;
        Event *event = new (m_event_memory.take(sizeof(Event))) Event(draft);
        this->push({ key, event });
        node->second.event = event;
    }

    static void deactivate(Arc &arc)
    {
        if (arc.event != nullptr) {
            arc.event->active = false;
            arc.event         = nullptr;
        }
    }

    bool settled_later(Event &l, Event &r)
    {
        this->settle(l, Circle::LowerX);
        this->settle(r, Circle::LowerX);
        if (l.circle.lower_x() != r.circle.lower_x())
            return r.circle.lower_x() < l.circle.lower_x();
        this->settle(l, Circle::CentreY);
        this->settle(r, Circle::CentreY);
        return r.circle.y() < l.circle.y();
    }

    bool later(const Entry &l, const Entry &r)
    {
        const int64_t gap = l.key - r.key;
        if (!m_keys_unordered && (gap > key_margin || gap < -key_margin))
            return gap > 0;
        return this->settled_later(*l.event, *r.event);
    }

    void rise(size_t hole, const Entry entry)
    {
        while (hole > 0) {
            const size_t parent = (hole - 1) / 2;
            if (!this->later(m_queue[parent], entry))
                break;
            m_queue[hole] = m_queue[parent];
            hole          = parent;
        }
        m_queue[hole] = entry;
    }

    void push(const Entry &entry)
    {
        m_queue.push_back(entry);
        this->rise(m_queue.size() - 1, entry);
    }

    void drop_first_circle()
    {
        m_event_memory.give(m_queue.front().event, sizeof(Event));
        const Entry  entry = m_queue.back();
        const size_t count = m_queue.size() - 1;
        size_t       hole  = 0;
        while (2 * hole + 2 < count) {
#ifdef PANCAKE_X86_ASM
            if (!m_keys_unordered) {
                hole = pancake_queue_descend(m_queue.data(), count, hole);
                if (2 * hole + 2 >= count)
                    break;
            }
#endif
            size_t child = 2 * hole + 2;
            if (this->later(m_queue[child], m_queue[child - 1]))
                --child;
            m_queue[hole] = m_queue[child];
            hole          = child;
        }
        if (2 * hole + 2 == count) {
            m_queue[hole] = m_queue[count - 1];
            hole          = count - 1;
        }
        m_queue.pop_back();
        if (count > 0)
            this->rise(hole, entry);
    }

    Diagram          &m_diagram;
    std::vector<Site> m_inserted, m_sites;
    SweepSites        m_table;
    size_t            m_segments = 0, m_next_site = 0;
    NodePool          m_beach_memory, m_event_memory;
    BeachLine         m_beach_line{ BeachOrder(m_table), PoolAllocator<std::pair<const BeachKey, Arc>>(m_beach_memory) };

    std::priority_queue<EndPoint, std::vector<EndPoint>, LaterEndPoint> m_end_points;
    std::vector<Entry>                                                  m_queue;
    bool                                                                m_keys_unordered = false;

    typename Predicates::template event_comparison_predicate<Site, Circle> m_event_order;
    Formation                                                              m_formation;
};

template<typename SegmentIterator, typename Diagram>
void build_voronoi(SegmentIterator begin, SegmentIterator end, Diagram *diagram)
{
    using Segment = typename std::iterator_traits<SegmentIterator>::value_type;
    using Traits  = boost::polygon::segment_traits<Segment>;
    using Point   = boost::polygon::detail::point_2d<boost::int32_t>;

    const auto to_point = [](const auto &point) {
        using PointTraits = boost::polygon::point_traits<std::decay_t<decltype(point)>>;
        return Point(boost::int32_t(PointTraits::get(point, boost::polygon::HORIZONTAL)), boost::int32_t(PointTraits::get(point, boost::polygon::VERTICAL)));
    };
    if (!std::all_of(begin, end, [&to_point](const Segment &segment) {
            return VoronoiSweep<Diagram>::fits(to_point(Traits::get(segment, boost::polygon::LOW))) && VoronoiSweep<Diagram>::fits(to_point(Traits::get(segment, boost::polygon::HIGH)));
        })) {
        boost::polygon::voronoi_builder<boost::int32_t, VoronoiTraits> builder;
        for (; begin != end; ++begin) {
            const Point from = to_point(Traits::get(*begin, boost::polygon::LOW)), to = to_point(Traits::get(*begin, boost::polygon::HIGH));
            builder.insert_segment(from.x(), from.y(), to.x(), to.y());
        }
        builder.construct(diagram);
        return;
    }
    VoronoiSweep<Diagram> sweep(*diagram);
    sweep.reserve(size_t(std::distance(begin, end)));
    for (; begin != end; ++begin)
        sweep.insert_segment(to_point(Traits::get(*begin, boost::polygon::LOW)), to_point(Traits::get(*begin, boost::polygon::HIGH)));
    sweep.construct();
}

}

#endif
