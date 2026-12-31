// Copyright (c) 2026, The CryLo Project
//
// All rights reserved.

#pragma once

#include <cstdint>
#include <string>
#include <vector>

namespace cryptonote
{
  struct proxy_authorization_lease
  {
    std::string lease_id;
    std::string key_id;
    std::string installation_sha256;
    std::string challenge_sha256;
    std::string release_sha256;
    std::string network;
    std::uint32_t protocol_version = 0;
    std::uint32_t policy_version = 0;
    std::uint64_t max_hashrate_hs = 0;
    std::int64_t issued_at = 0;
    std::int64_t not_before = 0;
    std::int64_t expires_at = 0;
    std::uint64_t revocation_epoch = 0;
  };

  class proxy_authorization_verifier
  {
  public:
    static constexpr std::uint32_t supported_protocol_version = 1;
    static constexpr std::uint64_t maximum_hashrate_hs = 40000;
    static constexpr std::int64_t maximum_lease_lifetime_seconds = 900;

    static bool decode_base64url(const std::string &input,
      std::vector<std::uint8_t> &output);
    static bool sha256_hex(const std::vector<std::uint8_t> &input,
      std::string &output);
    static bool verify_installation_signature(
      const std::vector<std::uint8_t> &installation_public_key,
      const std::string &message,
      const std::string &encoded_signature);

    static bool verify(const std::string &encoded_lease,
      const std::string &encoded_signature,
      const std::vector<std::uint8_t> &verification_public_key,
      const std::string &required_key_id,
      const std::string &required_network,
      const std::string &required_challenge_sha256,
      std::uint64_t minimum_revocation_epoch,
      std::int64_t now,
      proxy_authorization_lease &lease,
      std::string &error);
  };
}
