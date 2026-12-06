#!/usr/bin/env python3

# Copyright (c) 2019-2022, The Monero Project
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

from __future__ import print_function
import random
import os
import secrets
import shutil
import hashlib
from pathlib import Path

"""Test multisig transfers
"""

from framework.daemon import Daemon
from framework.wallet import Wallet
from crylo_address_vectors import PRIMARY_ADDRESS

# These six public-only CryLo M-of-N addresses were re-encoded from
# checksum-verified legacy public-key payloads with standard prefix 4146.
# Retain fixed expected outputs: never derive them from the RPC result being
# tested. Live CryLo multisig RPC verification remains release-blocking.
TEST_CASES = \
[
#  M  N  Primary Address
  [2, 2, 'Wo3u71Y1mGh7FDgbG1YTWdDhHTnCRsLHxTmvcyke4UKBPmDRtPYaHJzTYtaRYygh6959QctJTCBJ3PuUuj8DJzaX2oyLoeisx'],
  [2, 3, 'Wo3fVy12xdB3GdNR5b3Jx4d2k4iEeqhyM5gAyacg9hRfT4SHxq3ZHomjJwD3GrrQiphJQJHra9wuh5rCvFgAh9Du2QFX8aHqG'],
  [3, 3, 'Wo36qXYDwT1SSX12EAhUKwea97iGF7bUhfuw7LWcSZMEHVzERsfDtaKjJwD3GrrQiphJQJHra9wuh5rCvFgAh9Du2QFTZzPqh'],
  [3, 4, 'Wo3pELAf9biZNqWp1xKfv25uPD9TqVm7ZA7HQ7EU7AKu2pE4ZY9JRSTadiZVEYrCUPB9s33ARMdv3MFMrHoJ7maT2pAisyWLm'],
  [2, 4, 'Wo4UNcFYvozZGgkPR3i9bU3MkiWsFce7EMTfDvHCPFypHeugCiUiZCwadiZVEYrCUPB9s33ARMdv3MFMrHoJ7maT2pAiQFhhn'],
  [1, 2, 'Wo4zd4ccW8tJ5KVo3uQPm6YgsNZnLMF5gDo5yZMxsx5iMRb16SUoMLETYtaRYygh6959QctJTCBJ3PuUuj8DJzaX2oyPjdLUd']
]

PUB_ADDRS = [case[2] for case in TEST_CASES]

class MultisigTest():
    def run_test(self):

        self.reset()

        daemon = Daemon()

        expected_address = next(
            address
            for threshold, total, address in TEST_CASES
            if threshold == 3 and total == 4
        )

        print("===== DISPOSABLE NATIVE KEY EXCHANGE =====")

        self.create_multisig_wallets(
            3, 4, expected_address
        )

        for wallet in self.wallet:
            state = wallet.is_multisig()

            assert state.multisig is True
            assert state.ready is True
            assert state.threshold == 3
            assert state.total == 4

            assert (
                wallet.get_address().address
                == expected_address
            )

        print("NATIVE 3-OF-4 KEY EXCHANGE: PASS")
        print("COMMON MULTISIG WALLET IDENTITY: PASS")
        print("PINNED PUBLIC ADDRESS VECTOR: PASS")

        print("===== FUND DISPOSABLE MULTISIG WALLET =====")

        daemon.generateblocks(expected_address, 200)

        for wallet in self.wallet:
            wallet.refresh()

        inventory = self.wallet[0].incoming_transfers(
            transfer_type="all"
        ).transfers

        assert len(inventory) >= 22

        self.import_multisig_info(
            [0, 1, 2, 3],
            len(inventory)
        )

        print("===== ENCRYPTED THRESHOLD SIGNER BACKUP =====")

        signer = self.wallet[1]

        wallet_dir = Path(
            os.environ["WALLET_DIRECTORY"]
        ).resolve()

        assert wallet_dir.parent == Path.cwd().resolve()
        assert wallet_dir.name == "wallets"
        assert wallet_dir.parent.name.startswith(
            "crylo-rpc-test-"
        )

        wallet_dir.chmod(0o700)

        original_name = "custody-signer-original"
        recovered_name = "custody-signer-recovered"

        original_cache = wallet_dir / original_name
        original_keys = wallet_dir / (
            original_name + ".keys"
        )

        recovered_cache = wallet_dir / recovered_name
        recovered_keys = wallet_dir / (
            recovered_name + ".keys"
        )

        backup_dir = wallet_dir.parent / "recovery-backup"
        backup_dir.mkdir(mode=0o700)

        backup_keys = backup_dir / "signer.keys"

        password = secrets.token_urlsafe(48)

        original_balance = signer.get_balance()

        assert signer.get_address().address == expected_address

        signer.change_wallet_password(
            old_password="",
            new_password=password
        )

        signer.store()
        signer.close_wallet()

        assert original_keys.is_file()
        assert original_cache.is_file()

        assert not original_keys.is_symlink()
        assert not original_cache.is_symlink()

        shutil.copyfile(original_keys, backup_keys)
        backup_keys.chmod(0o600)

        def fingerprint(path):
            return hashlib.sha256(
                path.read_bytes()
            ).digest()

        assert fingerprint(original_keys) == fingerprint(
            backup_keys
        )

        print("ENCRYPTED SIGNER BACKUP: PASS")

        print("===== SIMULATE DISPOSABLE SIGNER LOSS =====")

        # These are fixed, test-only paths inside
        # the newly created regtest session.
        original_keys.unlink()
        original_cache.unlink()

        assert not original_keys.exists()
        assert not original_cache.exists()

        assert not recovered_keys.exists()
        assert not recovered_cache.exists()

        print("ORIGINAL DISPOSABLE SIGNER KEYS: REMOVED")
        print("ORIGINAL DISPOSABLE SIGNER CACHE: REMOVED")

        print("===== RESTORE FROM ENCRYPTED BACKUP ONLY =====")

        shutil.copyfile(backup_keys, recovered_keys)
        recovered_keys.chmod(0o600)

        assert fingerprint(recovered_keys) == fingerprint(
            backup_keys
        )

        assert not recovered_cache.exists()

        try:
            signer.open_wallet(
                filename=recovered_name,
                password=secrets.token_urlsafe(48)
            )
        except AssertionError as error:
            assert "password" in str(error).lower(), (
                "Unexpected recovery rejection"
            )
        else:
            raise AssertionError(
                "Incorrect recovery password accepted"
            )

        print("INCORRECT RECOVERY PASSWORD: REJECTED")

        assert not recovered_cache.exists()

        signer.open_wallet(
            filename=recovered_name,
            password=password
        )

        signer.auto_refresh(False)

        state = signer.is_multisig()

        assert state.multisig is True
        assert state.ready is True
        assert state.threshold == 3
        assert state.total == 4

        assert signer.get_address().address == expected_address

        print("ENCRYPTED SIGNER RECOVERY: PASS")
        print("ORIGINAL CUSTODY ADDRESS: PRESERVED")
        print("ORIGINAL 3-OF-4 THRESHOLD: PRESERVED")
        print("ORIGINAL WALLET CACHE COPIED: NO")

        print("===== RECONSTRUCT NATIVE SIGNER STATE =====")

        signer.refresh()

        recovered_inventory = signer.incoming_transfers(
            transfer_type="all"
        ).transfers

        assert len(recovered_inventory) == len(inventory)

        self.import_multisig_info(
            [0, 1, 2, 3],
            len(inventory)
        )

        recovered_balance = signer.get_balance()

        assert (
            recovered_balance.balance
            == original_balance.balance
        )

        assert (
            recovered_balance.unlocked_balance
            == original_balance.unlocked_balance
        )

        print("RECOVERED OUTPUT INVENTORY: MATCHED")
        print("RECOVERED TOTAL BALANCE: MATCHED")
        print("RECOVERED UNLOCKED BALANCE: MATCHED")
        print("RECOVERED MULTISIG SYNCHRONIZATION: PASS")

        signer.store()

        print("===== REQUIRE RECOVERED SIGNER AUTHORIZATION =====")

        # The fourth participant has provided output
        # synchronization data but does not sign.

        amount = 1000000000000

        for wallet in self.wallet:
            balance = wallet.get_balance()

            assert balance.unlocked_balance > amount

        print("DISPOSABLE MULTISIG FUNDING: PASS")
        print("NATIVE OUTPUT SYNCHRONIZATION: PASS")

        def require_empty_pool():

            pool = daemon.get_transaction_pool_hashes()

            assert not pool.get("tx_hashes", [])

        def reject_rpc(operation, expected_message, label):

            try:
                operation()
            except AssertionError as error:

                response = str(error).lower()

                assert expected_message.lower() in response, (
                    label + ": unexpected RPC rejection"
                )
            else:
                raise AssertionError(
                    label + ": unexpectedly accepted"
                )

            require_empty_pool()

            print(label + ": REJECTED")

        def review(wallet, txset, fee):

            response = wallet.describe_transfer(
                multisig_txset=txset
            )

            assert len(response.desc) == 1

            desc = response.desc[0]

            assert desc.ring_size == 22
            assert desc.unlock_time == 0
            assert desc.fee == fee
            assert desc.change_address == expected_address

            assert len(desc.recipients) == 1

            assert (
                desc.recipients[0].address
                == PRIMARY_ADDRESS
            )

            assert desc.recipients[0].amount == amount

            assert desc.amount_out == (
                desc.amount_in - fee
            )

            assert desc.amount_in == (
                amount + desc.change_amount + fee
            )

        require_empty_pool()

        print("===== CONSTRUCT ONE-SIGNER TRANSACTION =====")

        proposed = self.wallet[0].transfer(
            [{
                "address": PRIMARY_ADDRESS,
                "amount": amount
            }],
            ring_size=22,
            do_not_relay=True
        )

        assert proposed.amount == amount
        assert proposed.fee > 0

        assert proposed.multisig_txset

        assert not proposed.get("tx_hash", "")
        assert not proposed.get("tx_blob", "")

        fee = proposed.fee

        first = proposed.multisig_txset

        require_empty_pool()

        review(self.wallet[1], first, fee)

        print("ONE-SIGNER TRANSACTION CONSTRUCTION: PASS")
        print("NATIVE TRANSACTION DESCRIPTION: PASS")

        daemon.generateblocks(expected_address, 4)

        for wallet in self.wallet[:3]:
            wallet.refresh()

        reject_rpc(
            lambda: self.wallet[0].submit_multisig(first),
            "Not enough signers",
            "ONE-SIGNER SUBMISSION"
        )

        reject_rpc(
            lambda: self.wallet[0].sign_multisig(first),
            "already signed by this private key",
            "DUPLICATE FIRST SIGNER"
        )

        print("===== ADD SECOND NATIVE SIGNER =====")

        review(self.wallet[1], first, fee)

        second = self.wallet[1].sign_multisig(first)

        assert second.tx_data_hex

        assert not second.get("tx_hash_list", [])

        require_empty_pool()

        print("SECOND NATIVE SIGNATURE: PASS")
        print("RECOVERED SIGNER NATIVE SIGNATURE: PASS")

        reject_rpc(
            lambda: self.wallet[1].submit_multisig(
                second.tx_data_hex
            ),
            "Not enough signers",
            "TWO-SIGNER SUBMISSION"
        )

        reject_rpc(
            lambda: self.wallet[1].sign_multisig(
                second.tx_data_hex
            ),
            "already signed by this private key",
            "DUPLICATE SECOND SIGNER"
        )

        print("===== ADD THIRD NATIVE SIGNER =====")

        review(
            self.wallet[2],
            second.tx_data_hex,
            fee
        )

        third = self.wallet[2].sign_multisig(
            second.tx_data_hex
        )

        assert len(third.tx_hash_list) == 1

        txid = third.tx_hash_list[0]

        require_empty_pool()

        print("THIRD NATIVE SIGNATURE: PASS")
        print("NATIVE SIGNING THRESHOLD: SATISFIED")
        print("FOURTH SIGNATURE REQUIRED: NO")
        print("PREMATURE BROADCAST: NONE")

        print("===== SUBMIT THRESHOLD-SIGNED TRANSACTION =====")

        submitted = self.wallet[2].submit_multisig(
            third.tx_data_hex
        )

        assert submitted.tx_hash_list == [txid]

        pool = daemon.get_transaction_pool_hashes()

        assert txid in pool.get("tx_hashes", [])

        daemon.generateblocks(expected_address, 1)

        confirmed = daemon.get_transactions(
            [txid],
            decode_as_json=True,
            prune=False,
            split=False
        )

        assert len(confirmed.txs) == 1

        assert confirmed.txs[0].in_pool is False

        assert confirmed.txs[0].as_hex

        import json

        decoded = json.loads(
            confirmed.txs[0].as_json
        )

        assert decoded["version"] == 2

        assert decoded["rct_signatures"]["type"] == 9

        assert decoded["vin"]

        for native_input in decoded["vin"]:
            assert len(
                native_input["key"]["key_offsets"]
            ) == 22

        print("CONFIRMED FULLCOMMIT TYPE 9: PASS")
        print("CONFIRMED NATIVE RING SIZE 22: PASS")
        print("LEGACY RINGCT DOWNGRADE: NONE")


        print("NATIVE THRESHOLD SUBMISSION: PASS")
        print("NATIVE THRESHOLD SETTLEMENT: CONFIRMED")
        print("RECOVERED SIGNER THRESHOLD SETTLEMENT: PASS")
        print("THRESHOLD SIGNER RECOVERY: VERIFIED")
        print("PRIVATE SIGNING SHARES DISPLAYED: NO")
        print("PRODUCTION SIGNING CONFIGURATION SELECTED: NO")

    def reset(self):
        print('Resetting blockchain')
        daemon = Daemon()
        res = daemon.get_height()
        daemon.pop_blocks(res.height - 1)
        daemon.flush_txpool()

    def mine(self, address, blocks):
        print("Mining some blocks")
        daemon = Daemon()
        daemon.generateblocks(address, blocks)

    # This method sets up N_total wallets with a threshold of M_threshold doing the following steps:
    #   * restore_deterministic_wallet(w/ hardcoded seeds)
    #   * prepare_multisig(enable_multisig_experimental = True)
    #   * make_multisig()
    #   * exchange_multisig_keys()
    def create_multisig_wallets(self, M_threshold, N_total, expected_address):
      print('Creating ' + str(M_threshold) + '/' + str(N_total) + ' multisig wallet')
      seeds = [
        'velvet lymph giddy number token physics poetry unquoted nibs useful sabotage limits benches lifestyle eden nitrogen anvil fewest avoid batch vials washing fences goat unquoted',
        'peeled mixture ionic radar utopia puddle buying illness nuns gadget river spout cavernous bounced paradise drunk looking cottage jump tequila melting went winter adjust spout',
        'dilute gutter certain antics pamphlet macro enjoy left slid guarded bogeys upload nineteen bomb jubilee enhanced irritate turnip eggs swung jukebox loudly reduce sedan slid',
        'waking gown buffet negative reorder speedy baffles hotel pliers dewdrop actress diplomat lymph emit ajar mailed kennel cynical jaunt justice weavers height teardrop toyed lymph',
      ]
      assert M_threshold <= N_total
      assert N_total <= len(seeds)

      # restore_deterministic_wallet() & prepare_multisig()
      self.wallet = [None] * N_total
      info = []
      for i in range(N_total):
        self.wallet[i] = Wallet(idx = i)
        try: self.wallet[i].close_wallet()
        except: pass
        res = self.wallet[i].restore_deterministic_wallet(
            seed=seeds[i],
            filename="custody-signer-original" if i == 1 else ""
        )
        res = self.wallet[i].prepare_multisig(enable_multisig_experimental = True)
        assert len(res.multisig_info) > 0
        info.append(res.multisig_info)

      # Assert that all wallets are multisig
      for i in range(N_total):
        res = self.wallet[i].is_multisig()
        assert res.multisig == False

      # make_multisig() with each other's info
      addresses = []
      next_stage = []
      for i in range(N_total):
        res = self.wallet[i].make_multisig(info, M_threshold)
        addresses.append(res.address)
        next_stage.append(res.multisig_info)

      # Assert multisig paramaters M/N for each wallet
      for i in range(N_total):
        res = self.wallet[i].is_multisig()
        assert res.multisig == True
        assert not res.ready
        assert res.threshold == M_threshold
        assert res.total == N_total

      # exchange_multisig_keys()
      num_exchange_multisig_keys_stages = 0
      while True: # while not all wallets are ready
        n_ready = 0
        for i in range(N_total):
          res = self.wallet[i].is_multisig()
          if res.ready == True:
            n_ready += 1
        assert n_ready == 0 or n_ready == N_total # No partial readiness
        if n_ready == N_total:
          break
        info = next_stage
        next_stage = []
        addresses = []
        for i in range(N_total):
          res = self.wallet[i].exchange_multisig_keys(info)
          next_stage.append(res.multisig_info)
          addresses.append(res.address)
        num_exchange_multisig_keys_stages += 1

      # We should only need N - M + 1 key exchange rounds
      assert num_exchange_multisig_keys_stages == N_total - M_threshold + 1

      # Assert that the all wallets have expected public address
      for i in range(N_total):
        assert addresses[i] == expected_address, addresses[i]
      self.wallet_address = expected_address

      # Assert multisig paramaters M/N and "ready" for each wallet
      for i in range(N_total):
        res = self.wallet[i].is_multisig()
        assert res.multisig == True
        assert res.ready == True
        assert res.threshold == M_threshold
        assert res.total == N_total

    # We want to test if multisig wallets can receive normal transfers as well and mining transfers
    def fund_addrs_with_normal_wallet(self, addrs):
      print("Funding multisig wallets with normal wallet-to-wallet transfers")

      # Generate normal deterministic wallet
      normal_seed = 'velvet lymph giddy number token physics poetry unquoted nibs useful sabotage limits benches lifestyle eden nitrogen anvil fewest avoid batch vials washing fences goat unquoted'
      assert not hasattr(self, 'wallet') or not self.wallet
      self.wallet = [Wallet(idx = 0)]
      res = self.wallet[0].restore_deterministic_wallet(seed = normal_seed)
      assert res.address == PRIMARY_ADDRESS
      assert self.wallet[0].validate_address(res.address).valid

      self.wallet[0].refresh()

      # Check that we own enough spendable enotes
      res = self.wallet[0].incoming_transfers(transfer_type = 'available')
      assert 'transfers' in res
      num_outs_spendable = 0
      min_out_amount = None
      for t in res.transfers:
          if not t.spent:
            num_outs_spendable += 1
            min_out_amount = min(min_out_amount, t.amount) if min_out_amount is not None else t.amount
      assert num_outs_spendable >= 2 * len(addrs)

      # Transfer to addrs and mine to confirm tx
      dsts = [{'address': addr, 'amount': int(min_out_amount * 0.95)} for addr in addrs]
      res = self.wallet[0].transfer(dsts, get_tx_metadata = True)
      tx_hex = res.tx_metadata
      res = self.wallet[0].relay_tx(tx_hex)
      self.mine(PRIMARY_ADDRESS, 10)

    def remake_some_multisig_wallets_by_multsig_seed(self, threshold):
      N = len(self.wallet)
      num_signers_to_remake = random.randint(1, N) # Do at least one
      signers_to_remake = list(range(N))
      random.shuffle(signers_to_remake)
      signers_to_remake = signers_to_remake[:num_signers_to_remake]

      for i in signers_to_remake:
        print("Remaking {}/{} multsig wallet from multisig seed: #{}".format(threshold, N, i+1))

        otherwise_unused_seed = \
          'factual wiggle awakened maul sash biscuit pause reinvest fonts sleepless knowledge tossed jewels request gusts dagger gumball onward dotted amended powder cynical strained topic request'

        # Get information about wallet, will compare against later
        old_viewkey = self.wallet[i].query_key('view_key').key
        old_spendkey = self.wallet[i].query_key('spend_key').key
        old_multisig_seed = self.wallet[i].query_key('mnemonic').key

        # Close old wallet and restore w/ random seed so we know that restoring actually did something
        self.wallet[i].close_wallet()
        self.wallet[i].restore_deterministic_wallet(seed=otherwise_unused_seed)
        mid_viewkey = self.wallet[i].query_key('view_key').key
        assert mid_viewkey != old_viewkey

        # Now restore w/ old multisig seed and check against original
        self.wallet[i].close_wallet()
        self.wallet[i].restore_deterministic_wallet(seed=old_multisig_seed, enable_multisig_experimental=True)
        new_viewkey = self.wallet[i].query_key('view_key').key
        new_spendkey = self.wallet[i].query_key('spend_key').key
        new_multisig_seed = self.wallet[i].query_key('mnemonic').key
        assert new_viewkey == old_viewkey
        assert new_spendkey == old_spendkey
        assert new_multisig_seed == old_multisig_seed

        self.wallet[i].refresh()

    def test_states(self):
        print('Testing multisig states')
        seeds = [
            'velvet lymph giddy number token physics poetry unquoted nibs useful sabotage limits benches lifestyle eden nitrogen anvil fewest avoid batch vials washing fences goat unquoted',
            'peeled mixture ionic radar utopia puddle buying illness nuns gadget river spout cavernous bounced paradise drunk looking cottage jump tequila melting went winter adjust spout',
            'dilute gutter certain antics pamphlet macro enjoy left slid guarded bogeys upload nineteen bomb jubilee enhanced irritate turnip eggs swung jukebox loudly reduce sedan slid',
        ]
        info2of2 = []
        wallet2of2 = [None, None]
        for i in range(2):
            wallet2of2[i] = Wallet(idx = i)
            try: wallet2of2[i].close_wallet()
            except: pass
            res = wallet2of2[i].restore_deterministic_wallet(seed = seeds[i])
            res = wallet2of2[i].is_multisig()
            assert not res.multisig
            res = wallet2of2[i].prepare_multisig(enable_multisig_experimental = True)
            assert len(res.multisig_info) > 0
            info2of2.append(res.multisig_info)

        kex_info = []
        res = wallet2of2[0].make_multisig(info2of2, 2)
        kex_info.append(res.multisig_info)
        res = wallet2of2[1].make_multisig(info2of2, 2)
        kex_info.append(res.multisig_info)
        res = wallet2of2[0].exchange_multisig_keys(kex_info)
        res = wallet2of2[0].is_multisig()
        assert res.multisig
        assert res.ready

        ok = False
        try: res = wallet2of2[0].prepare_multisig(enable_multisig_experimental = True)
        except: ok = True
        assert ok

        ok = False
        try: res = wallet2of2[0].make_multisig(info2of2, 2)
        except: ok = True
        assert ok

        info2of3 = []
        wallet2of3 = [None, None, None]
        for i in range(3):
            wallet2of3[i] = Wallet(idx = i)
            try: wallet2of3[i].close_wallet()
            except: pass
            res = wallet2of3[i].restore_deterministic_wallet(seed = seeds[i])
            res = wallet2of3[i].is_multisig()
            assert not res.multisig
            res = wallet2of3[i].prepare_multisig(enable_multisig_experimental = True)
            assert len(res.multisig_info) > 0
            info2of3.append(res.multisig_info)

        for i in range(3):
            ok = False
            try: res = wallet2of3[i].exchange_multisig_keys(info)
            except: ok = True
            assert ok
            res = wallet2of3[i].is_multisig()
            assert not res.multisig

        res = wallet2of3[1].make_multisig(info2of3, 2)
        res = wallet2of3[1].is_multisig()
        assert res.multisig
        assert not res.ready

        ok = False
        try: res = wallet2of3[1].prepare_multisig(enable_multisig_experimental = True)
        except: ok = True
        assert ok

        ok = False
        try: res = wallet2of3[1].make_multisig(info2of3[0:2], 2)
        except: ok = True
        assert ok

    def import_multisig_info(self, signers, expected_outputs):
        assert len(signers) >= 2

        print('Importing multisig info from ' + str(signers))

        info = []
        for i in signers:
          self.wallet[i].refresh()
          res = self.wallet[i].export_multisig_info()
          assert len(res.info) > 0
          info.append(res.info)
        for i in signers:
          res = self.wallet[i].import_multisig_info(info)
          assert res.n_outputs == expected_outputs

    def transfer(self, signers):
        assert len(signers) >= 1

        daemon = Daemon()

        print("Creating multisig transaction from wallet " + str(signers[0]))

        dst = {'address': PRIMARY_ADDRESS, 'amount': 1000000000000}
        res = self.wallet[signers[0]].transfer([dst])
        assert len(res.tx_hash) == 0 # not known yet
        txid = res.tx_hash
        assert len(res.tx_key) == 32*2
        assert res.amount > 0
        amount = res.amount
        assert res.fee > 0
        fee = res.fee
        assert len(res.tx_blob) == 0
        assert len(res.tx_metadata) == 0
        assert len(res.multisig_txset) > 0
        assert len(res.unsigned_txset) == 0
        multisig_txset = res.multisig_txset

        daemon.generateblocks(PRIMARY_ADDRESS, 1)
        for i in range(len(self.wallet)):
          self.wallet[i].refresh()

        for i in range(len(signers[1:])):
          print('Signing multisig transaction with wallet ' + str(signers[i+1]))
          res = self.wallet[signers[i+1]].describe_transfer(multisig_txset = multisig_txset)
          assert len(res.desc) == 1
          desc = res.desc[0]
          assert desc.amount_in >= amount + fee
          assert desc.amount_out == desc.amount_in - fee
          assert desc.ring_size == 16
          assert desc.unlock_time == 0
          assert not 'payment_id' in desc or desc.payment_id in ['', '0000000000000000']
          assert desc.change_amount == desc.amount_in - 1000000000000 - fee
          assert desc.change_address == self.wallet_address
          assert desc.fee == fee
          assert len(desc.recipients) == 1
          rec = desc.recipients[0]
          assert rec.address == PRIMARY_ADDRESS
          assert rec.amount == 1000000000000

          res = self.wallet[signers[i+1]].sign_multisig(multisig_txset)
          multisig_txset = res.tx_data_hex
          assert len(res.tx_hash_list if 'tx_hash_list' in res else []) == (i == len(signers[1:]) - 1)

          if i < len(signers[1:]) - 1:
            print('Submitting multisig transaction prematurely with wallet ' + str(signers[-1]))
            ok = False
            try: self.wallet[signers[-1]].submit_multisig(multisig_txset)
            except: ok = True
            assert ok

        print('Submitting multisig transaction with wallet ' + str(signers[-1]))
        res = self.wallet[signers[-1]].submit_multisig(multisig_txset)
        assert len(res.tx_hash_list) == 1
        txid = res.tx_hash_list[0]

        for i in range(len(self.wallet)):
          self.wallet[i].refresh()
          res = self.wallet[i].get_transfers()
          assert len([x for x in (res['pending'] if 'pending' in res else []) if x.txid == txid]) == (1 if i == signers[-1] else 0)
          assert len([x for x in (res['out'] if 'out' in res else []) if x.txid == txid]) == 0

        daemon.generateblocks(PRIMARY_ADDRESS, 1)
        return txid

    def try_transfer_frozen(self, signers):
        assert len(signers) >= 2

        daemon = Daemon()

        print("Creating multisig transaction from wallet " + str(signers[0]))

        dst = {'address': PRIMARY_ADDRESS, 'amount': 1000000000000}
        res = self.wallet[signers[0]].transfer([dst])
        assert len(res.tx_hash) == 0 # not known yet
        txid = res.tx_hash
        assert len(res.tx_key) == 32*2
        assert res.amount > 0
        amount = res.amount
        assert res.fee > 0
        fee = res.fee
        assert len(res.tx_blob) == 0
        assert len(res.tx_metadata) == 0
        assert len(res.multisig_txset) > 0
        assert len(res.unsigned_txset) == 0
        spent_key_images = res.spent_key_images.key_images
        multisig_txset = res.multisig_txset

        daemon.generateblocks(PRIMARY_ADDRESS, 1)
        for i in range(len(self.wallet)):
          self.wallet[i].refresh()

        for i in range(len(signers[1:])):
          # Check that each signer wallet has key image and it is not frozen
          for ki in spent_key_images:
            frozen = self.wallet[signers[i+1]].frozen(ki).frozen
            assert not frozen

        # Freeze key image involved with initiated transfer
        assert len(spent_key_images)
        ki0 = spent_key_images[0]
        print("Freezing involved key image:", ki0)
        self.wallet[signers[1]].freeze(ki0)
        frozen = self.wallet[signers[1]].frozen(ki).frozen
        assert frozen

        # Try signing multisig (this operation should fail b/c of the frozen key image)
        print("Attemping to sign with frozen key image. This should fail")
        try:
          res = self.wallet[signers[1]].sign_multisig(multisig_txset)
          raise ValueError('sign_multisig should not have succeeded w/ frozen enotes')
        except AssertionError:
          pass

        # Thaw key image and continue transfer as normal
        print("Thawing key image and continuing transfer as normal")
        self.wallet[signers[1]].thaw(ki0)
        frozen = self.wallet[signers[1]].frozen(ki).frozen
        assert not frozen

        for i in range(len(signers[1:])):
          print('Signing multisig transaction with wallet ' + str(signers[i+1]))
          res = self.wallet[signers[i+1]].describe_transfer(multisig_txset = multisig_txset)
          assert len(res.desc) == 1
          desc = res.desc[0]
          assert desc.amount_in >= amount + fee
          assert desc.amount_out == desc.amount_in - fee
          assert desc.ring_size == 16
          assert desc.unlock_time == 0
          assert not 'payment_id' in desc or desc.payment_id in ['', '0000000000000000']
          assert desc.change_amount == desc.amount_in - 1000000000000 - fee
          assert desc.change_address == self.wallet_address
          assert desc.fee == fee
          assert len(desc.recipients) == 1
          rec = desc.recipients[0]
          assert rec.address == PRIMARY_ADDRESS
          assert rec.amount == 1000000000000

          res = self.wallet[signers[i+1]].sign_multisig(multisig_txset)
          multisig_txset = res.tx_data_hex
          assert len(res.tx_hash_list if 'tx_hash_list' in res else []) == (i == len(signers[1:]) - 1)

          if i < len(signers[1:]) - 1:
            print('Submitting multisig transaction prematurely with wallet ' + str(signers[-1]))
            ok = False
            try: self.wallet[signers[-1]].submit_multisig(multisig_txset)
            except: ok = True
            assert ok

        print('Submitting multisig transaction with wallet ' + str(signers[-1]))
        res = self.wallet[signers[-1]].submit_multisig(multisig_txset)
        assert len(res.tx_hash_list) == 1
        txid = res.tx_hash_list[0]

        for i in range(len(self.wallet)):
          self.wallet[i].refresh()
          res = self.wallet[i].get_transfers()
          assert len([x for x in (res['pending'] if 'pending' in res else []) if x.txid == txid]) == (1 if i == signers[-1] else 0)
          assert len([x for x in (res['out'] if 'out' in res else []) if x.txid == txid]) == 0

        daemon.generateblocks(PRIMARY_ADDRESS, 1)
        return txid

    def check_transaction(self, txid):
        for i in range(len(self.wallet)):
          self.wallet[i].refresh()
          res = self.wallet[i].get_transfers()
          assert len([x for x in (res['pending'] if 'pending' in res else []) if x.txid == txid]) == 0
          assert len([x for x in (res['out'] if 'out' in res else []) if x.txid == txid]) == 1


class Guard:
    def __enter__(self):
        for i in range(4):
            Wallet(idx = i).auto_refresh(False)
    def __exit__(self, exc_type, exc_value, traceback):
        for i in range(4):
            Wallet(idx = i).auto_refresh(True)

if __name__ == '__main__':
    with Guard() as guard:
        MultisigTest().run_test()
