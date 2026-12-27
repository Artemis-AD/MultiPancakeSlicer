#include "MoveArchive.hpp"

#include "libslic3r/Exception.hpp"

#include <boost/nowide/cstdio.hpp>

#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstring>
#include <type_traits>

namespace Slic3r {

void LineMap::push_back(unsigned int line, size_t count)
{
    if (m_runs.empty() || m_runs.back().line + (unsigned int) (m_size - m_runs.back().first) != line)
        m_runs.push_back({ m_size, line });
    m_size += count;
}

void LineMap::back(unsigned int line)
{
    if (m_runs.back().first == --m_size)
        m_runs.pop_back();
    push_back(line);
}

void LineMap::shift_tail(size_t count)
{
    if (count == 0)
        return;
    const size_t first = m_size - count;
    size_t       run   = find(first, 0);
    if (m_runs[run].first != first) {
        m_runs.insert(m_runs.begin() + run + 1, { first, m_runs[run].line + (unsigned int) (first - m_runs[run].first) });
        ++run;
    }
    for (; run < m_runs.size(); ++run)
        ++m_runs[run].line;
}

size_t LineMap::find(size_t index, size_t hint) const
{
    if (hint < m_runs.size() && m_runs[hint].first <= index) {
        for (size_t run = hint; run < std::min(hint + 4, m_runs.size()); ++run)
            if (run + 1 == m_runs.size() || m_runs[run + 1].first > index)
                return run;
    }
    return size_t(std::upper_bound(m_runs.begin(), m_runs.end(), index, [](size_t value, const Run &run) { return value < run.first; }) - m_runs.begin()) - 1;
}

unsigned int LineMap::remap(unsigned int line, size_t &hint) const
{
    if (line == 0 || line > m_size)
        return line;
    hint = find(line - 1, hint);
    return m_runs[hint].line + (unsigned int) (line - 1 - m_runs[hint].first);
}

#ifdef _MSC_VER
#define SLIC3R_NOINLINE __declspec(noinline)
#else
#define SLIC3R_NOINLINE __attribute__((noinline))
#endif

namespace {

using Move = MoveArchive::Move;

struct Word
{
    enum Index { Line, Kind, X, Y, Z, DeltaE, Feedrate, ActualFeedrate, Width, Height, Mm3, Time, StealthTime, LayerId, State, Flags, Count };
};
using Words = std::array<uint32_t, Word::Count>;
static_assert(sizeof(Move) == sizeof(Words), "MoveArchive stores every word of a MoveVertex.");
static_assert(offsetof(Move, extrusion_role) == offsetof(Move, type) + 1 && offsetof(Move, cp_color_id) == offsetof(Move, type) + 3);
static_assert(offsetof(Move, clearance_from_unknown) == offsetof(Move, internal_only) + 3);

inline Words to_words(const Move &move)
{
    Words words;
    std::memcpy(words.data(), static_cast<const void *>(&move), sizeof(words));
    return words;
}

inline Move to_move(const Words &words)
{
    Move move;
    std::memcpy(static_cast<void *>(&move), words.data(), sizeof(words));
    return move;
}

class ByteWriter
{
public:
    explicit ByteWriter(uint8_t *at) : m_at(at) {}
    template<class T> void put(const T &value)
    {
        std::memcpy(m_at, &value, sizeof(T));
        m_at += sizeof(T);
    }
    uint8_t *at() const { return m_at; }

private:
    uint8_t *m_at;
};

class ByteReader
{
public:
    explicit ByteReader(const uint8_t *at) : m_at(at) {}
    template<class T> T get()
    {
        T value;
        std::memcpy(&value, m_at, sizeof(T));
        m_at += sizeof(T);
        return value;
    }

private:
    const uint8_t *m_at;
};

constexpr double PositionSteps = 1000., ExtrusionSteps = 1e5;

inline int64_t steps_of(double value, double steps)
{
    const double scaled = value * steps;
    return std::abs(scaled) < 1e12 ? int64_t(std::llrint(scaled)) : 0;
}

struct Steps
{
    int64_t x{ 0 }, y{ 0 };

    static Steps of(const Move &move, const Vec3d &offset)
    {
        return { steps_of(double(move.position.x()) - offset.x(), PositionSteps), steps_of(double(move.position.y()) - offset.y(), PositionSteps) };
    }
    void place(Move &move, const Vec3d &offset) const
    {
        move.position.x() = float(double(x) / PositionSteps + offset.x());
        move.position.y() = float(double(y) / PositionSteps + offset.y());
    }
};

inline bool fits_short(int64_t value) { return value >= INT16_MIN && value <= INT16_MAX; }

enum Bit { LineBit, KindBit, RawXYBit, ZBit, RawDeltaEBit, FeedrateBit, ActualFeedrateBit, WidthBit, HeightBit, Mm3Bit, OtherBit, StateBit, FlagsBit, ManyBit };
constexpr int    BetweenShift = ManyBit + 1;
constexpr size_t MaxMoveBytes = 2 * sizeof(uint16_t) + sizeof(Move);

struct BetweenBits
{
    enum { NewSpeed = 1, NewState = 2, Raw = 4 };
};

SLIC3R_NOINLINE void interpolate(const Move &from, const Move &to, float t, Move &move)
{
    move.position = from.position + t * (to.position - from.position);
    if (from.type != to.type)
        return;
    move.delta_extruder = lerp(from.delta_extruder, to.delta_extruder, t);
    if (to.type != EMoveType::Wipe) {
        move.width  = lerp(from.width, to.width, t);
        move.height = lerp(from.height, to.height, t);
    }
}

inline void between(const Move &from, const Move &to, float t, Move &move)
{
    move               = to;
    move.time          = { 0.f, 0.f };
    move.internal_only = true;
    move.timing_only   = true;
    interpolate(from, to, t, move);
}

class BlockCoder
{
public:
    explicit BlockCoder(const std::vector<Vec3d> &offsets) : m_offsets(offsets) {}

    uint8_t *pack(const Move *moves, size_t count, uint8_t *bytes)
    {
        ByteWriter out(bytes);
        for (size_t i = 0; i < count;) {
            size_t real = i;
            while (real < count && moves[real].timing_only)
                ++real;
            if (real == count) {
                out.put(uint16_t(0xffff));
                for (; i < count; ++i)
                    out.put(without_time(moves[i]));
                break;
            }
            this->pack_real(moves[real], real - i, out);
            float speed = moves[real].actual_feedrate;
            for (; i < real; ++i)
                this->pack_between(moves[i], moves[real], speed, out);
            m_last = moves[real];
            ++i;
        }
        return out.at();
    }

    void unpack(const uint8_t *bytes, size_t count, Move *moves)
    {
        ByteReader in(bytes);
        for (size_t i = 0; i < count;) {
            const auto mask = in.get<uint16_t>();
            if (mask == 0xffff) {
                for (; i < count; ++i)
                    moves[i] = to_move(in.get<Words>());
                break;
            }
            const size_t extra = mask >> ManyBit & 1 ? in.get<uint16_t>() : mask >> BetweenShift;
            Move        &real  = moves[i + extra];
            this->unpack_real(mask, in, real);
            float speed = real.actual_feedrate;
            for (size_t end = i + extra; i < end; ++i)
                this->unpack_between(real, speed, in, moves[i]);
            m_last = moves[i++];
        }
    }

private:
    const Vec3d &offset(const Move &move) const
    {
        static const Vec3d none = Vec3d::Zero();
        return move.extruder_id < m_offsets.size() ? m_offsets[move.extruder_id] : none;
    }

    void pack_real(const Move &move, size_t extra, ByteWriter &out)
    {
        const Words words = to_words(move), last = to_words(m_last);
        uint32_t    mask  = 0;
        const auto  differs = [&](Bit bit, bool different) {
            mask |= uint32_t(different) << bit;
            return different;
        };
        const Steps steps = Steps::of(move, this->offset(move));
        Move        placed = move;
        steps.place(placed, this->offset(move));
        const Words   placed_words = to_words(placed);
        const int64_t dx = steps.x - m_steps.x, dy = steps.y - m_steps.y;
        const bool    raw_xy = placed_words[Word::X] != words[Word::X] || placed_words[Word::Y] != words[Word::Y] || !fits_short(dx) || !fits_short(dy);
        const int64_t e      = steps_of(move.delta_extruder, ExtrusionSteps);
        Move          extruded = move;
        extruded.delta_extruder = float(double(e) / ExtrusionSteps);
        const bool raw_e = !fits_short(e) || to_words(extruded)[Word::DeltaE] != words[Word::DeltaE];
        differs(LineBit, words[Word::Line] != last[Word::Line] + 1);
        differs(KindBit, words[Word::Kind] != last[Word::Kind]);
        differs(RawXYBit, raw_xy);
        differs(ZBit, words[Word::Z] != last[Word::Z]);
        differs(RawDeltaEBit, raw_e);
        differs(FeedrateBit, words[Word::Feedrate] != last[Word::Feedrate]);
        differs(ActualFeedrateBit, words[Word::ActualFeedrate] != last[Word::ActualFeedrate]);
        differs(WidthBit, words[Word::Width] != last[Word::Width]);
        differs(HeightBit, words[Word::Height] != last[Word::Height]);
        differs(Mm3Bit, words[Word::Mm3] != last[Word::Mm3]);
        differs(OtherBit, words[Word::StealthTime] != 0 || words[Word::LayerId] != last[Word::LayerId]);
        differs(StateBit, words[Word::State] != last[Word::State]);
        differs(FlagsBit, words[Word::Flags] != last[Word::Flags]);
        const bool many = extra > 2;
        out.put(uint16_t(mask | uint32_t(many) << ManyBit | uint32_t(many ? 0 : extra) << BetweenShift));
        if (many)
            out.put(uint16_t(extra));
        const auto put = [&](Bit bit, Word::Index word) {
            if (mask >> bit & 1)
                out.put(words[word]);
        };
        put(LineBit, Word::Line);
        put(KindBit, Word::Kind);
        if (raw_xy) {
            out.put(words[Word::X]);
            out.put(words[Word::Y]);
        } else {
            out.put(int16_t(dx));
            out.put(int16_t(dy));
        }
        put(ZBit, Word::Z);
        if (raw_e)
            out.put(words[Word::DeltaE]);
        else
            out.put(int16_t(e));
        put(FeedrateBit, Word::Feedrate);
        put(ActualFeedrateBit, Word::ActualFeedrate);
        put(WidthBit, Word::Width);
        put(HeightBit, Word::Height);
        put(Mm3Bit, Word::Mm3);
        out.put(words[Word::Time]);
        put(OtherBit, Word::StealthTime);
        put(OtherBit, Word::LayerId);
        put(StateBit, Word::State);
        put(FlagsBit, Word::Flags);
        m_steps = steps;
    }

    void unpack_real(uint16_t mask, ByteReader &in, Move &move)
    {
        const auto get = [mask, &in](Bit bit, auto &value) {
            static_assert(sizeof(value) == sizeof(uint32_t));
            if (mask >> bit & 1)
                value = in.get<std::decay_t<decltype(value)>>();
        };
        move = m_last;
        ++move.gcode_id;
        get(LineBit, move.gcode_id);
        if (mask >> KindBit & 1) {
            const auto kind = in.get<std::array<uint8_t, 4>>();
            std::memcpy(static_cast<void *>(&move.type), kind.data(), kind.size());
        }
        const Vec3d &origin = this->offset(move);
        const bool   raw_xy = mask >> RawXYBit & 1;
        if (raw_xy) {
            move.position.x() = in.get<float>();
            move.position.y() = in.get<float>();
            m_steps           = Steps::of(move, origin);
        } else {
            m_steps.x += in.get<int16_t>();
            m_steps.y += in.get<int16_t>();
            m_steps.place(move, origin);
        }
        get(ZBit, move.position.z());
        move.delta_extruder = mask >> RawDeltaEBit & 1 ? in.get<float>() : float(double(in.get<int16_t>()) / ExtrusionSteps);
        get(FeedrateBit, move.feedrate);
        get(ActualFeedrateBit, move.actual_feedrate);
        get(WidthBit, move.width);
        get(HeightBit, move.height);
        get(Mm3Bit, move.mm3_per_mm);
        move.time = { in.get<float>(), 0.f };
        get(OtherBit, move.time[1]);
        get(OtherBit, move.layer_id);
        get(StateBit, move.state);
        if (mask >> FlagsBit & 1) {
            const auto flags = in.get<std::array<uint8_t, 4>>();
            std::memcpy(static_cast<void *>(&move.internal_only), flags.data(), flags.size());
        }
    }

    void pack_between(const Move &move, const Move &real, float &speed, ByteWriter &out) const
    {
        const float t            = move.time[0];
        Move        expected;
        between(m_last, real, t, expected);
        expected.actual_feedrate = move.actual_feedrate;
        expected.state           = move.state;
        const Words words        = without_time(move);
        if (words != to_words(expected)) {
            out.put(uint8_t(BetweenBits::Raw));
            out.put(words);
            return;
        }
        const bool new_speed = words[Word::ActualFeedrate] != float_bits(speed), new_state = move.state != real.state;
        out.put(uint8_t((new_speed ? BetweenBits::NewSpeed : 0) | (new_state ? BetweenBits::NewState : 0)));
        out.put(t);
        if (new_speed)
            out.put(move.actual_feedrate);
        if (new_state)
            out.put(uint32_t(move.state));
        speed = move.actual_feedrate;
    }

    void unpack_between(const Move &real, float &speed, ByteReader &in, Move &move) const
    {
        const auto bits = in.get<uint8_t>();
        if (bits & BetweenBits::Raw) {
            move = to_move(in.get<Words>());
            return;
        }
        between(m_last, real, in.get<float>(), move);
        if (bits & BetweenBits::NewSpeed)
            speed = in.get<float>();
        if (bits & BetweenBits::NewState)
            move.state = in.get<uint32_t>();
        move.actual_feedrate = speed;
    }

    static Words without_time(Move move)
    {
        move.time[0] = 0.f;
        return to_words(move);
    }

    static uint32_t float_bits(float value)
    {
        uint32_t bits;
        std::memcpy(&bits, &value, sizeof(bits));
        return bits;
    }

    const std::vector<Vec3d> &m_offsets;
    Move                      m_last;
    Steps                     m_steps;
};

inline bool same_bits(const JointPose &a, const JointPose &b)
{
    const std::array<double, 5> left{ a.xyz.x(), a.xyz.y(), a.xyz.z(), a.rot[0], a.rot[1] }, right{ b.xyz.x(), b.xyz.y(), b.xyz.z(), b.rot[0], b.rot[1] };
    return std::memcmp(left.data(), right.data(), sizeof(left)) == 0;
}

}

void finish_move(Move &move)
{
    if (move.type == EMoveType::Wipe) {
        move.width  = GCodeProcessor::Wipe_Width;
        move.height = GCodeProcessor::Wipe_Height;
    }
}

MoveArchive::MoveArchive(std::vector<Vec3d> offsets, bool joints, std::string spill_path)
    : m_offsets(std::move(offsets)), m_joints(joints), m_spill_path(std::move(spill_path))
{
    if (m_spill_path.empty())
        return;
    if ((m_spill = boost::nowide::fopen(m_spill_path.c_str(), "w+b")) == nullptr)
        throw RuntimeError("Cannot create the move file " + m_spill_path);
    m_spill_unlinked = boost::nowide::remove(m_spill_path.c_str()) == 0;
}

MoveArchive::~MoveArchive()
{
    try {
        m_tasks.wait();
    } catch (...) {
    }
    if (m_spill != nullptr) {
        std::fclose(m_spill);
        if (!m_spill_unlinked)
            boost::nowide::remove(m_spill_path.c_str());
    }
}

constexpr int AxisBits = 3, IndexBits = 16 - AxisBits;
static_assert(MoveArchive::block_size <= size_t(1) << IndexBits);

JointPose MoveArchive::expected_joint(const Move &move, int single_precision_axes) const
{
    JointPose joint;
    const Vec3d offset = move.extruder_id < m_offsets.size() ? m_offsets[move.extruder_id] : Vec3d::Zero();
    for (int axis = 0; axis < 3; ++axis) {
        const double thousandths = std::rint((double(move.position[axis]) - offset[axis]) * 1000.);
        const double value       = thousandths / 1000. + 0.;
        joint.xyz[axis]          = single_precision_axes >> axis & 1 ? double(float(value)) : value;
    }
    return joint;
}

MoveArchive::Block &MoveArchive::open(std::unique_ptr<Move[]> moves, std::unique_ptr<JointPose[]> joints)
{
    Block &block      = m_blocks.emplace_back();
    block.open_moves  = std::move(moves);
    block.open_joints = std::move(joints);
    return block;
}

void MoveArchive::close(Block &block, bool finished)
{
    if (!finished)
        std::for_each_n(block.open_moves.get(), block_size, finish_move);
    this->pack(block);
    std::fill_n(block.open_moves.get(), block_size, Move());
    if (block.open_joints)
        std::fill_n(block.open_joints.get(), block_size, JointPose());
    std::lock_guard<std::mutex> lock(m_mutex);
    m_free_moves.emplace_back(std::move(block.open_moves));
    if (block.open_joints)
        m_free_joints.emplace_back(std::move(block.open_joints));
}

void MoveArchive::append(std::unique_ptr<Move[]> moves, std::unique_ptr<JointPose[]> joints, bool finished)
{
    Block &block = this->open(std::move(moves), std::move(joints));
    if (m_pending.load() >= MaxPending) {
        this->close(block, finished);
        return;
    }
    ++m_pending;
    m_tasks.run([this, &block, finished]() {
        this->close(block, finished);
        --m_pending;
    });
}

static std::vector<MoveArchive::Extent> printed_extents(const Move *moves)
{
    std::vector<MoveArchive::Extent> extents;
    size_t                           recent = 0;
    for (const Move *move = moves; move != moves + MoveArchive::block_size; ++move) {
        if (move->type != EMoveType::Extrude || move->extrusion_role == ExtrusionRole::erCustom)
            continue;
        const auto covers = [move](const MoveArchive::Extent &extent) { return extent.state == move->state && extent.extruder == move->extruder_id; };
        if (extents.empty() || !covers(extents[recent])) {
            recent = size_t(std::find_if(extents.begin(), extents.end(), covers) - extents.begin());
            if (recent == extents.size())
                extents.push_back({ move->state, move->extruder_id, move->position.head<2>(), move->position.head<2>() });
        }
        MoveArchive::Extent &extent = extents[recent];
        extent.low  = extent.low.cwiseMin(move->position.head<2>());
        extent.high = extent.high.cwiseMax(move->position.head<2>());
    }
    return extents;
}

void MoveArchive::pack(Block &block)
{
    const Move      *moves  = block.open_moves.get();
    block.extents           = printed_extents(moves);
    const JointPose *joints = block.open_joints.get();
    std::vector<uint8_t> scratch;
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        if (!m_scratch.empty()) {
            scratch = std::move(m_scratch.back());
            m_scratch.pop_back();
        }
    }
    scratch.resize(block_size * MaxMoveBytes + sizeof(uint16_t));
    block.size = size_t(BlockCoder(m_offsets).pack(moves, block_size, scratch.data()) - scratch.data());
    if (m_spill == nullptr)
        block.bytes = pack_bytes(scratch.data(), block.size);
    {
        std::lock_guard<std::mutex> lock(m_mutex);
        if (m_spill != nullptr) {
            block.offset = m_spilled;
            this->seek(block.offset);
            if (std::fwrite(scratch.data(), 1, block.size, m_spill) != block.size)
                throw RuntimeError("Cannot write the move file " + m_spill_path + "\nIs the disk full?\n");
            m_spilled += block.size;
        }
        m_scratch.emplace_back(std::move(scratch));
    }
    if (!m_joints)
        return;
    bool      known = false;
    JointPose following;
    for (size_t i = block_size; i-- > 0;) {
        if (!moves[i].timing_only) {
            following = this->expected_joint(moves[i]);
            known     = true;
            if (!same_bits(following, joints[i])) {
                int axes = 0;
                for (int axis = 0; axis < 3; ++axis)
                    axes |= int(following.xyz[axis] != joints[i].xyz[axis]) << axis;
                if (const JointPose rounded = this->expected_joint(moves[i], axes); same_bits(rounded, joints[i])) {
                    block.single_precision.emplace_back(uint16_t(axes << IndexBits | int(i)));
                    following = rounded;
                }
            }
        }
        if (!known || !same_bits(following, joints[i])) {
            block.joints.emplace_back(uint32_t(i), joints[i]);
            following = joints[i];
            known     = true;
        }
    }
    block.single_precision.shrink_to_fit();
    block.joints.shrink_to_fit();
}

void MoveArchive::seek(size_t offset) const
{
#ifdef _WIN32
    const bool placed = _fseeki64(m_spill, int64_t(offset), SEEK_SET) == 0;
#else
    const bool placed = fseeko(m_spill, off_t(offset), SEEK_SET) == 0;
#endif
    if (!placed)
        throw RuntimeError("Cannot seek in the move file " + m_spill_path);
}

void MoveArchive::read(size_t index, Move *moves, JointPose *joints) const
{
    const Block &block = m_blocks[index];
    if (m_spill != nullptr) {
        std::unique_ptr<uint8_t[]> bytes(new uint8_t[block.size]);
        {
            std::lock_guard<std::mutex> lock(m_mutex);
            this->seek(block.offset);
            if (std::fread(bytes.get(), 1, block.size, m_spill) != block.size)
                throw RuntimeError("Cannot read the move file " + m_spill_path);
        }
        BlockCoder(m_offsets).unpack(bytes.get(), block_size, moves);
    } else
        BlockCoder(m_offsets).unpack(block.bytes.get(), block_size, moves);
    size_t hint = 0;
    if (m_lines.size() > 0)
        for (size_t i = 0; i < block_size; ++i)
            moves[i].gcode_id = m_lines.remap(moves[i].gcode_id, hint);
    if (joints == nullptr)
        return;
    JointPose following;
    auto      stored  = block.joints.begin();
    auto      rounded = block.single_precision.begin();
    for (size_t i = block_size; i-- > 0;) {
        int axes = 0;
        if (rounded != block.single_precision.end() && (*rounded & ((1 << IndexBits) - 1)) == int(i))
            axes = *rounded++ >> IndexBits;
        if (stored != block.joints.end() && stored->first == i)
            following = (stored++)->second;
        else if (!moves[i].timing_only)
            following = this->expected_joint(moves[i], axes);
        joints[i] = following;
    }
}

MoveReader::MoveReader(const GCodeProcessorResult &result)
    : m_result(result), m_has_joints(result.archive ? result.archive->has_joints() : result.has_joints())
{}

void MoveReader::load(size_t block)
{
    if (m_slots[1 - m_recent].block == block) {
        m_recent = 1 - m_recent;
        return;
    }
    if (m_slots[m_recent].block != size_t(-1))
        m_recent = 1 - m_recent;
    Slot &slot = m_slots[m_recent];
    slot.block = size_t(-1);
    if (m_result.archive == nullptr || block >= m_result.archive->blocks()) {
        slot.moves  = m_result.moves.chunk(block);
        slot.joints = m_has_joints ? m_result.joints.chunk(block) : nullptr;
    } else {
        if (!slot.own_moves)
            slot.own_moves.reset(new Move[block_size]);
        if (m_has_joints && !slot.own_joints)
            slot.own_joints.reset(new JointPose[block_size]);
        m_result.archive->read(block, slot.own_moves.get(), slot.own_joints.get());
        slot.moves  = slot.own_moves.get();
        slot.joints = slot.own_joints.get();
    }
    slot.block = block;
}

}
