// Copyright (c) 2026, The CryLo Project
// All rights reserved.

#pragma once

#include "proxy_authorization.h"

#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace cryptonote
{
  class proxy_session_manager
  {
  public:
    static constexpr std::uint64_t challenge_ttl_seconds = 120;
    static constexpr std::size_t maximum_challenges = 4096;
    static constexpr std::size_t maximum_sessions = 4096;

    struct challenge_result
    {
      bool issued = false;
      std::string challenge_id;
      std::string challenge;
      std::string challenge_sha256;
      std::int64_t issued_at = 0;
      std::int64_t expires_at = 0;
    };

    struct session_result
    {
      bool opened = false;
      std::string session_id;
      std::string installation_sha256;
      std::int64_t expires_at = 0;
      std::uint64_t max_hashrate_hs = 0;
      std::string error;
    };

    challenge_result issue(const std::vector<std::uint8_t> &installation_public_key,
      const std::vector<std::uint8_t> &random, std::int64_t now);

    session_result open(const std::string &challenge_id,
      const std::string &encoded_lease, const std::string &lease_signature,
      const std::string &installation_signature,
      const std::vector<std::uint8_t> &verification_public_key,
      const std::string &required_key_id, const std::string &required_network,
      std::uint64_t minimum_revocation_epoch, std::int64_t now);

    bool validate(const std::string &session_id, std::int64_t now,
      std::string &installation_sha256);
    void purge(std::int64_t now);

    static std::string proof_message(const std::string &challenge_id,
      const std::string &challenge, const std::string &encoded_lease);

  private:
    struct pending_challenge
    {
      std::vector<std::uint8_t> installation_public_key;
      std::string installation_sha256;
      std::string challenge;
      std::string challenge_sha256;
      std::int64_t expires_at = 0;
    };
    struct active_session
    {
      std::string installation_sha256;
      std::int64_t expires_at = 0;
    };

    void purge_unlocked(std::int64_t now);
    std::mutex mutex_;
    std::unordered_map<std::string, pending_challenge> challenges_;
    std::unordered_map<std::string, active_session> sessions_;
  };
}
