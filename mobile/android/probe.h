#pragma once
#include "randomx.h"
#include <memory>
#include <string>

inline std::string crylo_probe() {
    const unsigned char seed[32] = {1,2,3,4};
    const unsigned char blob[] = {0x43,0x72,0x79,0x4c,0x6f,0x01};
    unsigned char hash[RANDOMX_HASH_SIZE];
    using Cache = std::unique_ptr<randomx_cache, decltype(&randomx_release_cache)>;
    using Vm = std::unique_ptr<randomx_vm, decltype(&randomx_destroy_vm)>;
    Cache cache(randomx_alloc_cache(RANDOMX_FLAG_DEFAULT), randomx_release_cache);
    if (!cache) return "";
    randomx_init_cache(cache.get(), seed, sizeof(seed));
    Vm vm(randomx_create_vm(RANDOMX_FLAG_DEFAULT, cache.get(), nullptr), randomx_destroy_vm);
    if (!vm) return "";
    randomx_calculate_hash(vm.get(), blob, sizeof(blob), hash);
    const char* hex = "0123456789abcdef";
    std::string result;
    for (unsigned char c : hash) { result += hex[c >> 4]; result += hex[c & 15]; }
    return result;
}
