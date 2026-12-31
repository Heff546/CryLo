// Copyright (c) 2026, The CryLo Project
//
// All rights reserved.

#include "gtest/gtest.h"
#include "rpc/proxy_authorization.h"

#include <openssl/evp.h>

#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace
{
  using key_ptr = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
  using context_ptr = std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)>;
  using key_context_ptr = std::unique_ptr<EVP_PKEY_CTX, decltype(&EVP_PKEY_CTX_free)>;

  void put_u32(std::vector<std::uint8_t> &out, std::uint32_t value)
  {
    out.push_back(static_cast<std::uint8_t>(value >> 24));
    out.push_back(static_cast<std::uint8_t>(value >> 16));
    out.push_back(static_cast<std::uint8_t>(value >> 8));
    out.push_back(static_cast<std::uint8_t>(value));
  }

  void put_u64(std::vector<std::uint8_t> &out, std::uint64_t value)
  {
    for (int shift = 56; shift >= 0; shift -= 8)
      out.push_back(static_cast<std::uint8_t>(value >> shift));
  }

  void put_string(std::vector<std::uint8_t> &out, const std::string &value)
  {
    put_u32(out, static_cast<std::uint32_t>(value.size()));
    out.insert(out.end(), value.begin(), value.end());
  }

  std::string base64url(const std::vector<std::uint8_t> &value)
  {
    std::string out((value.size() + 2) / 3 * 4, '\0');
    const int size = EVP_EncodeBlock(reinterpret_cast<unsigned char *>(&out[0]),
      value.data(), value.size());
    out.resize(size);
    while (!out.empty() && out.back() == '=') out.pop_back();
    for (char &c : out)
    {
      if (c == '+') c = '-';
      else if (c == '/') c = '_';
    }
    return out;
  }

  struct signed_lease
  {
    std::string lease;
    std::string signature;
    std::vector<std::uint8_t> public_key;
  };

  signed_lease make_lease(std::uint64_t max_hashrate = 40000)
  {
    key_context_ptr key_context{EVP_PKEY_CTX_new_id(EVP_PKEY_ED25519, nullptr), EVP_PKEY_CTX_free};
    EXPECT_TRUE(key_context);
    EXPECT_EQ(EVP_PKEY_keygen_init(key_context.get()), 1);
    EVP_PKEY *raw_key = nullptr;
    EXPECT_EQ(EVP_PKEY_keygen(key_context.get(), &raw_key), 1);
    key_ptr key{raw_key, EVP_PKEY_free};

    std::vector<std::uint8_t> public_key(32);
    std::size_t public_key_size = public_key.size();
    EXPECT_EQ(EVP_PKEY_get_raw_public_key(key.get(), public_key.data(), &public_key_size), 1);

    const std::string hash(64, 'a');
    std::vector<std::uint8_t> payload;
    put_string(payload, "CryLoProxyAuth/lease/v1");
    put_string(payload, "lease-id");
    put_string(payload, "test-1");
    put_string(payload, hash);
    put_string(payload, hash);
    put_string(payload, hash);
    put_string(payload, "crylo-testnet-v4");
    put_u32(payload, 1);
    put_u32(payload, 1);
    put_u64(payload, max_hashrate);
    put_u64(payload, 1000);
    put_u64(payload, 995);
    put_u64(payload, 1300);
    put_u64(payload, 1);

    std::vector<std::uint8_t> message;
    put_string(message, "CryLoProxyAuth/lease/v1");
    message.insert(message.end(), payload.begin(), payload.end());

    context_ptr sign_context{EVP_MD_CTX_new(), EVP_MD_CTX_free};
    EXPECT_TRUE(sign_context);
    EXPECT_EQ(EVP_DigestSignInit(sign_context.get(), nullptr, nullptr, nullptr, key.get()), 1);
    std::vector<std::uint8_t> signature(64);
    std::size_t signature_size = signature.size();
    EXPECT_EQ(EVP_DigestSign(sign_context.get(), signature.data(), &signature_size,
      message.data(), message.size()), 1);
    signature.resize(signature_size);

    return {base64url(payload), base64url(signature), public_key};
  }
}

TEST(proxy_authorization, accepts_valid_bound_lease)
{
  const signed_lease input = make_lease();
  cryptonote::proxy_authorization_lease lease;
  std::string error;
  EXPECT_TRUE(cryptonote::proxy_authorization_verifier::verify(
    input.lease, input.signature, input.public_key, "test-1",
    "crylo-testnet-v4", std::string(64, 'a'), 1, 1000, lease, error));
  EXPECT_EQ(lease.max_hashrate_hs, 40000u);
  EXPECT_TRUE(error.empty());
}

TEST(proxy_authorization, rejects_tampering_and_binding_mismatch)
{
  signed_lease input = make_lease();
  cryptonote::proxy_authorization_lease lease;
  std::string error;

  input.signature[0] = input.signature[0] == 'A' ? 'B' : 'A';
  EXPECT_FALSE(cryptonote::proxy_authorization_verifier::verify(
    input.lease, input.signature, input.public_key, "test-1",
    "crylo-testnet-v4", std::string(64, 'a'), 1, 1000, lease, error));

  input = make_lease();
  EXPECT_FALSE(cryptonote::proxy_authorization_verifier::verify(
    input.lease, input.signature, input.public_key, "test-1",
    "crylo-testnet-v4", std::string(64, 'b'), 1, 1000, lease, error));
}

TEST(proxy_authorization, rejects_signed_cap_above_forty_kilohash)
{
  const signed_lease input = make_lease(40001);
  cryptonote::proxy_authorization_lease lease;
  std::string error;
  EXPECT_FALSE(cryptonote::proxy_authorization_verifier::verify(
    input.lease, input.signature, input.public_key, "test-1",
    "crylo-testnet-v4", std::string(64, 'a'), 1, 1000, lease, error));
  EXPECT_EQ(error, "lease policy rejected");
}
