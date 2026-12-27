#include "MeshCodecs.hpp"

namespace Slic3r {

extern "C" __attribute__((visibility("default"))) const MeshCodecs *pancake_mesh_codecs_v1()
{
    static const MeshCodecs codecs{load_assimp_textured_model, decode_drc, encode_drc};
    return &codecs;
}

}
