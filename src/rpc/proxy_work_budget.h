// Copyright (c) 2026, The CryLo Project
//
// All rights reserved.

#pragma once

#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>

namespace cryptonote
{
  class proxy_work_budget_manager
  {
  public:
    static constexpr std::uint64_t max_hashrate_hs = 40000;
    static constexpr std::uint64_t max_window_ms = 30000;
    static constexpr std::uint64_t max_burst_hashes = max_hashrate_hs * max_window_ms / 1000;
    static constexpr std::size_t max_installations = 4096;

    struct allocation
    {
      bool issued = false;
      std::uint64_t budget_id = 0;
      std::uint32_t nonce_start = 0;
      std::uint32_t nonce_count = 0;
      std::uint64_t expires_at_ms = 0;
      std::uint64_t retry_after_ms = 0;
    };

    explicit proxy_work_budget_manager(std::uint32_t initial_nonce = 0);

    allocation issue(const std::string &installation,
      const std::string &template_id, std::uint64_t now_ms,
      std::uint64_t duration_ms);

    bool consume(std::uint64_t budget_id, const std::string &installation,
      const std::string &template_id, std::uint32_t nonce,
      std::uint64_t now_ms);

    void purge(std::uint64_t now_ms);

  private:
    struct installation_state
    {
      std::uint64_t tokens = max_burst_hashes;
      std::uint64_t refill_remainder = 0;
      std::uint64_t last_refill_ms = 0;
      std::uint64_t last_seen_ms = 0;
    };

    struct budget
    {
      std::string installation;
      std::string template_id;
      std::uint32_t nonce_start = 0;
      std::uint32_t nonce_count = 0;
      std::uint64_t expires_at_ms = 0;
      bool consumed = false;
    };

    void refill(installation_state &state, std::uint64_t now_ms);
    void purge_unlocked(std::uint64_t now_ms);

    std::mutex mutex_;
    std::unordered_map<std::string, installation_state> installations_;
    std::unordered_map<std::uint64_t, budget> budgets_;
    std::uint64_t next_budget_id_ = 1;
    std::uint32_t next_nonce_;
  };
}
