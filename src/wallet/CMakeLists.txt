# Copyright (c) 2014-2022, The Monero Project
#
# All rights reserved.
#
# Redistribution and use in source and binary forms, with or without modification, are
# permitted provided that the following conditions are met:
#
# 1. Redistributions of source code must retain the above copyright notice, this list of
#    conditions and the following disclaimer.
#
# 2. Redistributions in binary form must reproduce the above copyright notice, this list
#    of conditions and the following disclaimer in the documentation and/or other
#    materials provided with the distribution.
#
# 3. Neither the name of the copyright holder nor the names of its contributors may be
#    used to endorse or promote products derived from this software without specific
#    prior written permission.
#
# THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY
# EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF
# MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL
# THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
# SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO,
# PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS
# INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT,
# STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF
# THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

# include (${PROJECT_SOURCE_DIR}/cmake/libutils.cmake)

set(CMAKE_ARCHIVE_OUTPUT_DIRECTORY ${CMAKE_BINARY_DIR}/lib)

set(wallet_sources
  wallet2.cpp
  wallet_args.cpp
  ringdb.cpp
  node_rpc_proxy.cpp
  message_store.cpp
  message_transporter.cpp
  wallet_rpc_payments.cpp
)

monero_find_all_headers(wallet_private_headers "${CMAKE_CURRENT_SOURCE_DIR}")

monero_private_headers(wallet
  ${wallet_private_headers})
monero_add_library(wallet
  ${wallet_sources}
  ${wallet_private_headers})
target_link_libraries(wallet
  PUBLIC
    rpc_base
    multisig
    common
    cryptonote_core
    mnemonics
    device_trezor
    net
    ${LMDB_LIBRARY}
    ${Boost_CHRONO_LIBRARY}
    ${Boost_SERIALIZATION_LIBRARY}
    ${Boost_FILESYSTEM_LIBRARY}
    ${Boost_SYSTEM_LIBRARY}
    ${Boost_THREAD_LIBRARY}
    ${Boost_REGEX_LIBRARY}
  PRIVATE
    ${EXTRA_LIBRARIES})

if(NOT IOS)
  set(wallet_rpc_sources
    wallet_rpc_server.cpp)

  set(wallet_rpc_headers)

  set(wallet_rpc_private_headers
    wallet_rpc_server.h)

  monero_private_headers(wallet_rpc_server
    ${wallet_rpc_private_headers})
  monero_add_executable(wallet_rpc_server
    ${wallet_rpc_sources}
    ${wallet_rpc_headers}
    ${wallet_rpc_private_headers})

  target_link_libraries(wallet_rpc_server
    PRIVATE
      wallet
      rpc_base
      cryptonote_core
      cncrypto
      common
      version
      daemonizer
      ${EPEE_READLINE}
      ${Boost_CHRONO_LIBRARY}
      ${Boost_PROGRAM_OPTIONS_LIBRARY}
      ${Boost_FILESYSTEM_LIBRARY}
      ${Boost_THREAD_LIBRARY}
      ${CMAKE_THREAD_LIBS_INIT}
      ${EXTRA_LIBRARIES})
  set_property(TARGET wallet_rpc_server
    PROPERTY
      OUTPUT_NAME "CryLo-wallet-rpc")
  install(TARGETS wallet_rpc_server DESTINATION bin)
endif()

add_subdirectory(api)


# Offline, testnet-only custody proof helper. Explicit opt-in and target only;
# not installed automatically and not included in ordinary wallet releases.
option(CRYLO_BUILD_CUSTODY_PROOF "Build the testnet-only native custody proof helper" OFF)
if(CRYLO_BUILD_CUSTODY_PROOF)
  if(NOT CMAKE_SYSTEM_NAME STREQUAL "Linux")
    message(FATAL_ERROR "Native custody proof helper requires reviewed Linux build")
  endif()
  monero_add_executable(native_custody_proof native_custody_proof.cpp)
  target_link_libraries(native_custody_proof PRIVATE
    wallet rpc_base cryptonote_core cncrypto common version
    ${Boost_CHRONO_LIBRARY} ${Boost_SERIALIZATION_LIBRARY}
    ${Boost_FILESYSTEM_LIBRARY} ${Boost_THREAD_LIBRARY}
    ${CMAKE_THREAD_LIBS_INIT} ${EXTRA_LIBRARIES})
  set_target_properties(native_custody_proof PROPERTIES
    OUTPUT_NAME "CryLo-custody-proof" EXCLUDE_FROM_ALL TRUE)
endif()

# Dedicated private infrastructure build, not a public release option.
# The witness remains compiled in; only root selects the local signer ID.
option(CRYLO_BUILD_PROTECTED_CUSTODY_SIGNER "Build the protected Linux testnet custody wallet" OFF)
set(CRYLO_CUSTODY_WITNESS_PUBLIC_KEY_HEX "" CACHE STRING "Dedicated custody witness raw Ed25519 public key")
if(CRYLO_BUILD_PROTECTED_CUSTODY_SIGNER)
  if(NOT CMAKE_SYSTEM_NAME STREQUAL "Linux")
    message(FATAL_ERROR "Protected custody signer requires Linux")
  endif()
  string(LENGTH "${CRYLO_CUSTODY_WITNESS_PUBLIC_KEY_HEX}" custody_witness_length)
  if(NOT custody_witness_length EQUAL 64 OR
      NOT CRYLO_CUSTODY_WITNESS_PUBLIC_KEY_HEX MATCHES "^[0-9a-f]+$" OR
      CRYLO_CUSTODY_WITNESS_PUBLIC_KEY_HEX MATCHES "^0+$")
    message(FATAL_ERROR "Protected custody signer requires one pinned raw Ed25519 witness public key")
  endif()
  set_property(SOURCE wallet2.cpp APPEND PROPERTY COMPILE_DEFINITIONS
    CRYLO_CUSTODY_PRESIGN_HOLD_EXPERIMENT
    CRYLO_CUSTODY_ROOT_SIGNER_ID
    "CRYLO_CUSTODY_WITNESS_KEY_HEX=\"${CRYLO_CUSTODY_WITNESS_PUBLIC_KEY_HEX}\"")
endif()
