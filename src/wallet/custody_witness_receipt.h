#pragma once

#include <openssl/evp.h>
#include <string>
#include <vector>

namespace crylo_custody
{
inline bool decode_hex(
    const std::string& text,
    size_t count,
    std::vector<unsigned char>& out)
{
    if (text.size() != count * 2)
        return false;

    auto digit = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        return -1;
    };

    out.resize(count);

    for (size_t i = 0; i < count; ++i)
    {
        const int a = digit(text[2*i]);
        const int b = digit(text[2*i+1]);

        if (a < 0 || b < 0)
            return false;

        out[i] = static_cast<unsigned char>(16*a+b);
    }

    return true;
}

inline bool verify_receipt(
    const std::string& public_key,
    const std::string& signer,
    const std::string& challenge,
    const std::string& prepared_digest,
    const std::string& signature,
    unsigned stage = 1)
{
    if (stage < 1 || stage > 3)
        return false;

    if (signer.empty() || signer.size() > 128)
        return false;

    for (const char c : signer)
        if (!((c >= 'a' && c <= 'z') ||
              (c >= 'A' && c <= 'Z') ||
              (c >= '0' && c <= '9') ||
              c == '_' || c == '-'))
            return false;

    std::vector<unsigned char> key, sig, nonce, digest;

    if (!decode_hex(public_key,32,key) ||
        !decode_hex(signature,64,sig) ||
        !decode_hex(challenge,32,nonce) ||
        !decode_hex(prepared_digest,32,digest))
        return false;

    if (public_key == std::string(64,'0') ||
        challenge == std::string(64,'0') ||
        prepared_digest == std::string(64,'0'))
        return false;

    const std::string message =
        (stage == 1
            ? std::string("CryLoNativeInitialAuthorization:v1\n")
            : std::string("CryLoNativeContinuationAuthorization:v1\n") +
              std::to_string(stage) + "\n") +
        signer + "\n" +
        challenge + "\n" +
        prepared_digest + "\n";

    EVP_PKEY* pk = EVP_PKEY_new_raw_public_key(
        EVP_PKEY_ED25519,nullptr,key.data(),key.size());

    if (!pk) return false;

    EVP_MD_CTX* ctx = EVP_MD_CTX_new();

    const bool valid =
        ctx &&
        EVP_DigestVerifyInit(
            ctx,nullptr,nullptr,nullptr,pk) == 1 &&
        EVP_DigestVerify(
            ctx,sig.data(),sig.size(),
            reinterpret_cast<const unsigned char*>(
                message.data()),
            message.size()) == 1;

    EVP_MD_CTX_free(ctx);
    EVP_PKEY_free(pk);

    return valid;
}
}
