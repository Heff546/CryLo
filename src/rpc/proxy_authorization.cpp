// Copyright (c) 2026, The CryLo Project
//
// All rights reserved.

#include "proxy_authorization.h"

#include <openssl/evp.h>
#include <openssl/sha.h>

#include <algorithm>
#include <array>
#include <cctype>
#include <limits>
#include <memory>

namespace cryptonote
{
  namespace
  {
    constexpr const char lease_schema[] = "CryLoProxyAuth/lease/v1";
    constexpr const char lease_domain[] = "CryLoProxyAuth/lease/v1";
    constexpr std::size_t maximum_payload_size = 4096;

    bool decode_base64url_impl(const std::string &input, std::vector<std::uint8_t> &output)
    {
      if (input.empty() || input.size() > maximum_payload_size * 2 ||
          input.size() % 4 == 1 || input.find('=') != std::string::npos)
        return false;

      std::string encoded = input;
      std::replace(encoded.begin(), encoded.end(), '-', '+');
      std::replace(encoded.begin(), encoded.end(), '_', '/');
      if (encoded.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") != std::string::npos)
        return false;

      while (encoded.size() % 4 != 0)
        encoded.push_back('=');

      output.assign(encoded.size() / 4 * 3, 0);
      const int size = EVP_DecodeBlock(output.data(),
        reinterpret_cast<const unsigned char *>(encoded.data()), encoded.size());
      if (size < 0)
        return false;

      std::size_t padding = 0;
      if (!encoded.empty() && encoded.back() == '=') ++padding;
      if (encoded.size() > 1 && encoded[encoded.size() - 2] == '=') ++padding;
      output.resize(static_cast<std::size_t>(size) - padding);
      return true;
    }

    class reader
    {
    public:
      explicit reader(const std::vector<std::uint8_t> &data) : data_{data} {}

      bool string(std::string &value)
      {
        std::uint32_t size = 0;
        if (!uint32(size) || size > maximum_payload_size || remaining() < size)
          return false;
        value.assign(reinterpret_cast<const char *>(data_.data() + offset_), size);
        offset_ += size;
        return true;
      }

      bool uint32(std::uint32_t &value)
      {
        if (remaining() < 4) return false;
        value = (static_cast<std::uint32_t>(data_[offset_]) << 24) |
          (static_cast<std::uint32_t>(data_[offset_ + 1]) << 16) |
          (static_cast<std::uint32_t>(data_[offset_ + 2]) << 8) |
          static_cast<std::uint32_t>(data_[offset_ + 3]);
        offset_ += 4;
        return true;
      }

      bool uint64(std::uint64_t &value)
      {
        if (remaining() < 8) return false;
        value = 0;
        for (unsigned i = 0; i < 8; ++i)
          value = (value << 8) | data_[offset_ + i];
        offset_ += 8;
        return true;
      }

      bool int64(std::int64_t &value)
      {
        std::uint64_t raw = 0;
        if (!uint64(raw) || raw > static_cast<std::uint64_t>(std::numeric_limits<std::int64_t>::max()))
          return false;
        value = static_cast<std::int64_t>(raw);
        return true;
      }

      bool finished() const { return offset_ == data_.size(); }

    private:
      std::size_t remaining() const { return data_.size() - offset_; }
      const std::vector<std::uint8_t> &data_;
      std::size_t offset_ = 0;
    };

    bool is_lower_hex_sha256(const std::string &value)
    {
      return value.size() == 64 && std::all_of(value.begin(), value.end(), [](char c) {
        return std::isdigit(static_cast<unsigned char>(c)) || (c >= 'a' && c <= 'f');
      });
    }

    void append_u32(std::vector<std::uint8_t> &data, std::uint32_t value)
    {
      data.push_back(static_cast<std::uint8_t>(value >> 24));
      data.push_back(static_cast<std::uint8_t>(value >> 16));
      data.push_back(static_cast<std::uint8_t>(value >> 8));
      data.push_back(static_cast<std::uint8_t>(value));
    }

    bool verify_ed25519(const std::vector<std::uint8_t> &public_key,
      const std::vector<std::uint8_t> &payload,
      const std::vector<std::uint8_t> &signature)
    {
      if (public_key.size() != 32 || signature.size() != 64)
        return false;

      using key_ptr = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
      using context_ptr = std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)>;
      key_ptr key{EVP_PKEY_new_raw_public_key(EVP_PKEY_ED25519, nullptr,
        public_key.data(), public_key.size()), EVP_PKEY_free};
      context_ptr context{EVP_MD_CTX_new(), EVP_MD_CTX_free};
      if (!key || !context || EVP_DigestVerifyInit(context.get(), nullptr, nullptr, nullptr, key.get()) != 1)
        return false;

      return EVP_DigestVerify(context.get(), signature.data(), signature.size(),
        payload.data(), payload.size()) == 1;
    }
  }

  bool proxy_authorization_verifier::decode_base64url(const std::string &input,
    std::vector<std::uint8_t> &output)
  {
    return decode_base64url_impl(input, output);
  }

  bool proxy_authorization_verifier::sha256_hex(
    const std::vector<std::uint8_t> &input, std::string &output)
  {
    std::array<unsigned char, SHA256_DIGEST_LENGTH> digest{};
    if (!SHA256(input.data(), input.size(), digest.data()))
      return false;
    static constexpr char hex[] = "0123456789abcdef";
    output.resize(digest.size() * 2);
    for (std::size_t i = 0; i < digest.size(); ++i)
    {
      output[2 * i] = hex[digest[i] >> 4];
      output[2 * i + 1] = hex[digest[i] & 15];
    }
    return true;
  }

  bool proxy_authorization_verifier::verify_installation_signature(
    const std::vector<std::uint8_t> &installation_public_key,
    const std::string &message, const std::string &encoded_signature)
  {
    std::vector<std::uint8_t> signature;
    if (!decode_base64url_impl(encoded_signature, signature))
      return false;
    const std::vector<std::uint8_t> bytes(message.begin(), message.end());
    return verify_ed25519(installation_public_key, bytes, signature);
  }

  bool proxy_authorization_verifier::verify(const std::string &encoded_lease,
    const std::string &encoded_signature,
    const std::vector<std::uint8_t> &verification_public_key,
    const std::string &required_key_id,
    const std::string &required_network,
    const std::string &required_challenge_sha256,
    std::uint64_t minimum_revocation_epoch,
    std::int64_t now,
    proxy_authorization_lease &lease,
    std::string &error)
  {
    std::vector<std::uint8_t> payload;
    std::vector<std::uint8_t> signature;
    if (!decode_base64url_impl(encoded_lease, payload) || payload.empty() || payload.size() > maximum_payload_size ||
        !decode_base64url_impl(encoded_signature, signature))
    {
      error = "invalid lease encoding";
      return false;
    }

    std::vector<std::uint8_t> signed_payload;
    append_u32(signed_payload, sizeof(lease_domain) - 1);
    signed_payload.insert(signed_payload.end(), lease_domain, lease_domain + sizeof(lease_domain) - 1);
    signed_payload.insert(signed_payload.end(), payload.begin(), payload.end());
    if (!verify_ed25519(verification_public_key, signed_payload, signature))
    {
      error = "invalid lease signature";
      return false;
    }

    reader input{payload};
    std::string schema;
    if (!input.string(schema) || !input.string(lease.lease_id) || !input.string(lease.key_id) ||
        !input.string(lease.installation_sha256) || !input.string(lease.challenge_sha256) ||
        !input.string(lease.release_sha256) || !input.string(lease.network) ||
        !input.uint32(lease.protocol_version) || !input.uint32(lease.policy_version) ||
        !input.uint64(lease.max_hashrate_hs) || !input.int64(lease.issued_at) ||
        !input.int64(lease.not_before) || !input.int64(lease.expires_at) ||
        !input.uint64(lease.revocation_epoch) || !input.finished())
    {
      error = "invalid lease payload";
      return false;
    }

    if (schema != lease_schema || lease.key_id != required_key_id || lease.network != required_network ||
        lease.challenge_sha256 != required_challenge_sha256 ||
        lease.protocol_version != supported_protocol_version)
    {
      error = "lease binding mismatch";
      return false;
    }

    if (!is_lower_hex_sha256(lease.installation_sha256) ||
        !is_lower_hex_sha256(lease.challenge_sha256) || !is_lower_hex_sha256(lease.release_sha256))
    {
      error = "invalid lease hash";
      return false;
    }

    if (lease.max_hashrate_hs == 0 || lease.max_hashrate_hs > maximum_hashrate_hs ||
        lease.revocation_epoch < minimum_revocation_epoch)
    {
      error = "lease policy rejected";
      return false;
    }

    if (lease.issued_at > now + 15 || lease.not_before > now || lease.expires_at < now ||
        lease.expires_at < lease.issued_at ||
        lease.expires_at - lease.issued_at > maximum_lease_lifetime_seconds)
    {
      error = "lease outside validity window";
      return false;
    }

    error.clear();
    return true;
  }
}
