#pragma once
#include "randomx.h"
#include <cstdint>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>
inline std::vector<uint8_t> pow_decode(const std::string& s) {
    if(s.size()%2) throw std::runtime_error("hex");
    std::vector<uint8_t> b;
    for(size_t i=0;i<s.size();i+=2){
        auto nib=[](char c)->unsigned {if(c>='0'&&c<='9')return c-'0';if(c>='a'&&c<='f')return c-'a'+10;throw std::runtime_error("hex");};
        b.push_back((nib(s[i])<<4)|nib(s[i+1]));
    }
    return b;
}
inline std::string pow_hex(const uint8_t* b,size_t n){
    const char* h="0123456789abcdef";std::string s;
    for(size_t i=0;i<n;++i){s+=h[b[i]>>4];s+=h[b[i]&15];}return s;
}
class CryloPow {
    using Cache=std::unique_ptr<randomx_cache,decltype(&randomx_release_cache)>;
    using Vm=std::unique_ptr<randomx_vm,decltype(&randomx_destroy_vm)>;
    Cache cache;
    Vm vm;
public:
    explicit CryloPow(const std::vector<uint8_t>& seed):cache(randomx_alloc_cache(RANDOMX_FLAG_DEFAULT),randomx_release_cache),vm(nullptr,randomx_destroy_vm){
        if(seed.size()!=32||!cache)throw std::runtime_error("cache");
        randomx_init_cache(cache.get(),seed.data(),seed.size());
        vm.reset(randomx_create_vm(RANDOMX_FLAG_DEFAULT,cache.get(),nullptr));
        if(!vm)throw std::runtime_error("vm");
    }
    std::string hash(const std::vector<uint8_t>& blob){
        if(blob.empty()||blob.size()>2048)throw std::runtime_error("blob");
        uint8_t out[32];randomx_calculate_hash(vm.get(),blob.data(),blob.size(),out);
        return pow_hex(out,32);
    }
};
