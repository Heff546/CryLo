// Copyright (c) 2026, The CryLo Project
//
// All rights reserved.

#include "proxy_work_budget.h"

#include <algorithm>
#include <limits>

namespace cryptonote
{
  namespace
  {
    constexpr std::uint64_t installation_idle_ttl_ms = 10 * 60 * 1000;
  }

  proxy_work_budget_manager::proxy_work_budget_manager(std::uint32_t initial_nonce)
    : next_nonce_(initial_nonce)
  {
  }

  proxy_work_budget_manager::allocation proxy_work_budget_manager::issue(
    const std::string &installation, const std::string &template_id,
    std::uint64_t now_ms, std::uint64_t duration_ms)
  {
    allocation result{};
    if (installation.empty() || template_id.empty() || duration_ms == 0 || duration_ms > max_window_ms)
      return result;

    const std::uint64_t requested = std::max<std::uint64_t>(1, max_hashrate_hs * duration_ms / 1000);
    if (requested > std::numeric_limits<std::uint32_t>::max())
      return result;

    std::lock_guard<std::mutex> lock{mutex_};
    purge_unlocked(now_ms);

    auto found = installations_.find(installation);
    if (found == installations_.end())
    {
      if (installations_.size() >= max_installations)
        return result;

      installation_state initial{};
      initial.last_refill_ms = now_ms;
      initial.last_seen_ms = now_ms;
      found = installations_.emplace(installation, initial).first;
    }

    installation_state &state = found->second;
    refill(state, now_ms);
    state.last_seen_ms = now_ms;

    if (state.tokens < requested)
    {
      const std::uint64_t missing = requested - state.tokens;
      result.retry_after_ms = (missing * 1000 + max_hashrate_hs - 1) / max_hashrate_hs;
      return result;
    }

    state.tokens -= requested;

    result.issued = true;
    result.budget_id = next_budget_id_++;
    result.nonce_start = next_nonce_;
    result.nonce_count = static_cast<std::uint32_t>(requested);
    result.expires_at_ms = now_ms + duration_ms;
    next_nonce_ += result.nonce_count;

    budgets_.emplace(result.budget_id, budget{
      installation,
      template_id,
      result.nonce_start,
      result.nonce_count,
      result.expires_at_ms,
      false
    });

    return result;
  }

  bool proxy_work_budget_manager::consume(std::uint64_t budget_id,
    const std::string &installation, const std::string &template_id,
    std::uint32_t nonce, std::uint64_t now_ms)
  {
    std::lock_guard<std::mutex> lock{mutex_};
    const auto found = budgets_.find(budget_id);
    if (found == budgets_.end())
      return false;

    budget &entry = found->second;
    if (entry.consumed || now_ms > entry.expires_at_ms ||
        entry.installation != installation || entry.template_id != template_id)
      return false;

    const std::uint32_t offset = nonce - entry.nonce_start;
    if (offset >= entry.nonce_count)
      return false;

    entry.consumed = true;
    return true;
  }

  void proxy_work_budget_manager::purge(std::uint64_t now_ms)
  {
    std::lock_guard<std::mutex> lock{mutex_};
    purge_unlocked(now_ms);
  }

  void proxy_work_budget_manager::refill(installation_state &state, std::uint64_t now_ms)
  {
    if (now_ms <= state.last_refill_ms)
      return;

    const std::uint64_t elapsed = now_ms - state.last_refill_ms;
    const std::uint64_t scaled = elapsed * max_hashrate_hs + state.refill_remainder;
    const std::uint64_t added = scaled / 1000;
    state.refill_remainder = scaled % 1000;
    state.tokens = std::min(max_burst_hashes, state.tokens + added);
    state.last_refill_ms = now_ms;
  }

  void proxy_work_budget_manager::purge_unlocked(std::uint64_t now_ms)
  {
    for (auto it = budgets_.begin(); it != budgets_.end();)
    {
      if (it->second.consumed || now_ms > it->second.expires_at_ms)
        it = budgets_.erase(it);
      else
        ++it;
    }

    for (auto it = installations_.begin(); it != installations_.end();)
    {
      if (now_ms > it->second.last_seen_ms && now_ms - it->second.last_seen_ms > installation_idle_ttl_ms)
        it = installations_.erase(it);
      else
        ++it;
    }
  }
}
