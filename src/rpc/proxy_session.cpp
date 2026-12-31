// Copyright (c) 2026, The CryLo Project
// All rights reserved.

#include "proxy_session.h"

#include <openssl/evp.h>

#include <iterator>

namespace cryptonote
{
  namespace
  {
    std::string base64url(const std::vector<std::uint8_t> &input)
    {
      if (input.empty()) return {};
      std::string output(4 * ((input.size() + 2) / 3), '\0');
      const int size = EVP_EncodeBlock(reinterpret_cast<unsigned char *>(&output[0]),
        input.data(), input.size());
      output.resize(size);
      while (!output.empty() && output.back() == '=') output.pop_back();
      for (char &c : output)
      {
        if (c == '+') c = '-';
        else if (c == '/') c = '_';
      }
      return output;
    }
  }

  proxy_session_manager::challenge_result proxy_session_manager::issue(
    const std::vector<std::uint8_t> &installation_public_key,
    const std::vector<std::uint8_t> &random, std::int64_t now)
  {
    challenge_result result{};
    if (installation_public_key.size() != 32 || random.size() != 32 || now < 0)
      return result;

    std::string installation_sha256;
    std::string challenge_sha256;
    if (!proxy_authorization_verifier::sha256_hex(installation_public_key, installation_sha256) ||
        !proxy_authorization_verifier::sha256_hex(random, challenge_sha256))
      return result;

    result.challenge = base64url(random);
    result.challenge_sha256 = challenge_sha256;
    result.challenge_id = challenge_sha256.substr(0, 32);
    result.issued_at = now;
    result.expires_at = now + challenge_ttl_seconds;

    std::lock_guard<std::mutex> lock{mutex_};
    purge_unlocked(now);
    if (challenges_.size() >= maximum_challenges || challenges_.count(result.challenge_id))
      return challenge_result{};
    challenges_.emplace(result.challenge_id, pending_challenge{
      installation_public_key, installation_sha256, result.challenge,
      result.challenge_sha256, result.expires_at});
    result.issued = true;
    return result;
  }

  proxy_session_manager::session_result proxy_session_manager::open(
    const std::string &challenge_id, const std::string &encoded_lease,
    const std::string &lease_signature, const std::string &installation_signature,
    const std::vector<std::uint8_t> &verification_public_key,
    const std::string &required_key_id, const std::string &required_network,
    std::uint64_t minimum_revocation_epoch, std::int64_t now)
  {
    session_result result{};
    std::lock_guard<std::mutex> lock{mutex_};
    purge_unlocked(now);
    const auto found = challenges_.find(challenge_id);
    if (found == challenges_.end())
    {
      result.error = "unknown or expired challenge";
      return result;
    }

    // Consume before verification so a failed or replayed proof cannot probe a challenge repeatedly.
    const pending_challenge challenge = found->second;
    challenges_.erase(found);
    if (!proxy_authorization_verifier::verify_installation_signature(
          challenge.installation_public_key,
          proof_message(challenge_id, challenge.challenge, encoded_lease),
          installation_signature))
    {
      result.error = "invalid installation proof";
      return result;
    }

    proxy_authorization_lease lease{};
    if (!proxy_authorization_verifier::verify(encoded_lease, lease_signature,
          verification_public_key, required_key_id, required_network,
          challenge.challenge_sha256, minimum_revocation_epoch, now, lease, result.error))
      return result;
    if (lease.installation_sha256 != challenge.installation_sha256)
    {
      result.error = "lease installation binding mismatch";
      return result;
    }
    if (sessions_.size() >= maximum_sessions)
    {
      result.error = "session capacity reached";
      return result;
    }

    result.session_id = lease.lease_id;
    result.installation_sha256 = lease.installation_sha256;
    result.expires_at = lease.expires_at;
    result.max_hashrate_hs = lease.max_hashrate_hs;
    if (sessions_.count(result.session_id))
    {
      result.error = "lease already used";
      return result;
    }
    sessions_.emplace(result.session_id,
      active_session{result.installation_sha256, result.expires_at});
    result.opened = true;
    return result;
  }

  bool proxy_session_manager::validate(const std::string &session_id,
    std::int64_t now, std::string &installation_sha256)
  {
    std::lock_guard<std::mutex> lock{mutex_};
    purge_unlocked(now);
    const auto found = sessions_.find(session_id);
    if (found == sessions_.end()) return false;
    installation_sha256 = found->second.installation_sha256;
    return true;
  }

  void proxy_session_manager::purge(std::int64_t now)
  {
    std::lock_guard<std::mutex> lock{mutex_};
    purge_unlocked(now);
  }

  std::string proxy_session_manager::proof_message(const std::string &challenge_id,
    const std::string &challenge, const std::string &encoded_lease)
  {
    return "CryLoProxyDaemon/session/v1\n" + challenge_id + "\n" +
      challenge + "\n" + encoded_lease;
  }

  void proxy_session_manager::purge_unlocked(std::int64_t now)
  {
    for (auto it = challenges_.begin(); it != challenges_.end();)
      it = now > it->second.expires_at ? challenges_.erase(it) : std::next(it);
    for (auto it = sessions_.begin(); it != sessions_.end();)
      it = now > it->second.expires_at ? sessions_.erase(it) : std::next(it);
  }
}
