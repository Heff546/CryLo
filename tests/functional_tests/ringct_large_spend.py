"""Opt-in regression for native large-input transaction construction.

Run only via the isolated functional_tests_rpc harness. No real wallets,
public network, or production relay. Optional settlement is confined to the
fresh offline fakechain. The deliberately large synthetic chain may take
considerable CPU time; this is not part of the default RPC test suite.
"""
import os
from framework.daemon import Daemon
from framework.wallet import Wallet

TARGET_OUTPUTS = 18321
MAX_GENERATED_BLOCKS = 21000
RING_SIZE = 22
INPUT_BUDGET = 32


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def output_count(daemon):
    d = daemon.get_output_distribution([0], 0, 0, cumulative=True).distributions[0]
    return int(d.distribution[-1])


def construct_bounded(wallet, method, params, metadata=False):
    # Explicit preview-only construction. Existing RPC defaults stay unchanged.
    params.update(account_index=0, subaddr_indices=[], priority=0,
                  ring_size=RING_SIZE, unlock_time=0, payment_id='',
                  get_tx_keys=False, do_not_relay=True, get_tx_hex=False,
                  get_tx_metadata=metadata, max_inputs_per_tx=INPUT_BUDGET)
    return wallet.rpc.send_json_rpc_request(dict(method=method, params=params,
                                                jsonrpc='2.0', id='0'))


def check_batches(res, minimum_inputs):
    groups = [list(g.key_images) for g in res.spent_key_images_list]
    require(len(groups) == len(res.tx_hash_list) == len(res.amount_list) == len(res.fee_list),
            'Batch response lengths mismatch')
    require(len(groups) > 1 and all(0 < len(g) <= INPUT_BUDGET for g in groups),
            'Input budget was not respected')
    images = [ki for group in groups for ki in group]
    require(len(set(images)) == len(images), 'Duplicate transaction inputs')
    require(len(images) >= minimum_inputs, 'Too few transaction inputs')
    require(all(int(a) > 0 for a in res.amount_list) and all(int(f) > 0 for f in res.fee_list),
            'Invalid payment amount or fee')
    print('Constructed batches:', len(groups), 'total inputs:', len(images),
          'maximum inputs per batch:', max(map(len, groups)), flush=True)
    return len(images)


def failure_summary(exc):
    # Report recognized reasons only; no transaction metadata or wallet identifiers.
    for reason in ('Transaction sanity check failed', 'Input budget reached',
                   'not enough unlocked money', 'Transaction would be too large',
                   'Created transaction(s) failed sanity check', 'Input budget was not respected',
                   'Batch response lengths mismatch', 'Missing or duplicate transaction inputs',
                   'Large payment amount or response mismatch', 'Sweep amount and fee reconciliation mismatch'):
        if reason.lower() in str(exc).lower():
            return reason
    return type(exc).__name__


def settle_disposable(daemon, sender, receiver, source, destination, amount):
    # Explicitly opt-in; the native preview-only RPC restriction stays intact.
    info = daemon.get_info()
    require(info.nettype == 'fakechain' and info.offline and info.tx_pool_size == 0,
            'Settlement requires an empty offline disposable fakechain')
    miner = Wallet(idx=2)
    miner.create_wallet(filename='ringct-regression-confirmation-miner')
    mining_address = miner.get_address().address
    require(len({source, destination, mining_address}) == 3, 'Distinct fixture wallets required')

    def confirm(wallet, result):
        info = daemon.get_info()
        require(info.nettype == 'fakechain' and info.offline and info.tx_pool_size == 0,
                'Unsafe settlement environment')
        hashes = list(result.tx_hash_list)
        metadata = list(result.tx_metadata_list)
        require(len(hashes) == len(metadata) and len(set(hashes)) == len(hashes),
                'Settlement metadata count mismatch')
        for expected, item in zip(hashes, metadata):
            require(wallet.relay_tx(item).tx_hash == expected, 'Unexpected settled transaction hash')
        require(daemon.get_info().tx_pool_size == len(hashes), 'Pool did not accept all fixture transactions')
        daemon.generateblocks(mining_address, 5)
        sender.refresh()
        receiver.refresh()
        require(daemon.get_info().tx_pool_size == 0, 'Fixture transaction pool not drained')
        for txid in hashes:
            require(wallet.get_transfer_by_txid(txid).transfer.confirmations >= 1,
                    'Fixture transaction not confirmed')

    receiver.refresh()
    before_sender = int(sender.get_balance().balance)
    original_inputs = {t.key_image for t in sender.incoming_transfers(transfer_type='available').transfers
                       if t.unlocked and not t.frozen and not t.spent}
    before_receiver = int(receiver.get_balance().balance)
    # An inbound bridge supplies one integrated address/payment ID for the
    # full request. Every bounded native transaction must preserve that ID.
    payment_id = '12345678abcdef90'
    integrated = receiver.make_integrated_address(
        standard_address=destination, payment_id=payment_id).integrated_address
    payment = construct_bounded(sender, 'transfer_split', {
        'destinations': [{'address': integrated, 'amount': amount}]}, metadata=True)
    check_batches(payment, 112)
    require(sum(map(int, payment.amount_list)) == amount, 'Settlement payment mismatch')
    payment_fees = sum(map(int, payment.fee_list))
    confirm(sender, payment)
    require(int(receiver.get_balance().balance) - before_receiver == amount,
            'Confirmed receiver amount mismatch')
    received = [receiver.get_transfer_by_txid(txid).transfer for txid in payment.tx_hash_list]
    require(all(t.type == 'in' and t.payment_id.lower() == payment_id for t in received),
            'Integrated bridge payment identity changed across batches')
    require(sum(int(t.amount) for t in received) == amount,
            'Integrated bridge atomic total mismatch')
    print('Integrated bridge payment identity and exact settlement: PASS', flush=True)
    require(before_sender - int(sender.get_balance().balance) == amount + payment_fees,
            'Confirmed sender debit mismatch')
    print('112-input payment settlement: PASS', flush=True)

    before = sender.get_balance()
    mature = [t for t in sender.incoming_transfers(transfer_type='available').transfers
              if t.unlocked and not t.frozen and not t.spent]
    require(sum(int(t.amount) for t in mature) == int(before.unlocked_balance),
            'Settlement sweep inventory mismatch')
    sweep = construct_bounded(sender, 'sweep_all', {
        'address': source, 'outputs': 1, 'below_amount': 0}, metadata=True)
    inventory = {t.key_image: t for t in mature}
    require(len(inventory) == len(mature) and all(inventory), 'Invalid mature input identities')
    selected = {ki for group in sweep.spent_key_images_list for ki in group.key_images}
    remaining_original = original_inputs.intersection(inventory)
    check_batches(sweep, len(remaining_original))
    require(selected.issubset(inventory), 'Sweep selected an unexpected input')
    require(remaining_original.issubset(selected), 'Sweep omitted an original mature mining input')
    excluded = set(inventory) - selected
    payment_hashes = set(payment.tx_hash_list)
    if excluded:
        require(all(inventory[ki].tx_hash in payment_hashes for ki in excluded),
                'Sweep excluded non-payment outputs')
        require(max(int(inventory[ki].amount) for ki in excluded) <
                min(int(inventory[ki].amount) for ki in selected),
                'Excluded change is not smaller than every selected input')
    selected_amount = sum(int(inventory[ki].amount) for ki in selected)
    residual = sum(int(inventory[ki].amount) for ki in excluded)
    fees = sum(map(int, sweep.fee_list))
    require(selected_amount + residual == int(before.unlocked_balance),
            'Settlement sweep residual mismatch')
    require(sum(map(int, sweep.amount_list)) + fees == selected_amount,
            'Settlement sweep fee mismatch')
    print('Mature inputs before sweep:', len(mature), flush=True)
    print('Original mature inputs consolidated:', len(remaining_original), flush=True)
    print('Excluded payment change outputs:', len(excluded), flush=True)
    print('Excluded payment change atomic units:', residual, flush=True)
    confirm(sender, sweep)
    after = {t.key_image: t for t in sender.incoming_transfers(transfer_type='all').transfers}
    require(all(ki in after and after[ki].spent for ki in selected),
            'Confirmed sweep did not spend every selected input')
    require(all(ki in after and not after[ki].spent and
                int(after[ki].amount) == int(inventory[ki].amount) for ki in excluded),
            'Excluded payment change was not preserved')
    require(int(before.balance) - int(sender.get_balance().balance) == fees,
            'Confirmed self-sweep balance mismatch')
    print('Consolidation settlement: PASS', flush=True)
    print('Public-network transactions: NO', flush=True)


def main():
    daemon = Daemon()
    info = daemon.get_info()
    require(info.nettype == 'fakechain' and info.offline and info.height == 1,
            'Expected a fresh offline disposable regtest chain')
    sender, receiver = Wallet(idx=0), Wallet(idx=1)
    sender.create_wallet(filename='ringct-regression-sender')
    receiver.create_wallet(filename='ringct-regression-receiver')
    source = sender.get_address().address
    destination = receiver.get_address().address
    require(source != destination, 'Disposable wallets must be distinct')

    daemon.generateblocks(source, 200)
    generated = 200
    while output_count(daemon) < TARGET_OUTPUTS and generated < MAX_GENERATED_BLOCKS:
        batch = min(250, MAX_GENERATED_BLOCKS - generated)
        daemon.generateblocks(destination, batch)
        generated += batch
        if generated % 1000 == 200:
            print('Regtest generated blocks:', generated, flush=True)
    daemon.generateblocks(destination, 300)
    count = output_count(daemon)
    require(count >= TARGET_OUTPUTS, 'Synthetic RingCT population too small')
    sender.refresh()
    require(sender.get_height().height == daemon.get_height().height,
            'Disposable wallet has not synchronized')
    amounts = sorted((int(t.amount) for t in
                      sender.incoming_transfers(transfer_type='available').transfers
                      if t.unlocked and not t.frozen and not t.spent), reverse=True)
    require(len(amounts) >= 120, 'Insufficient mature disposable outputs')
    unlocked = int(sender.get_balance().unlocked_balance)
    require(sum(amounts) == unlocked, 'Unlocked output inventory mismatch')
    print('RingCT population:', count, flush=True)
    print('Mature disposable inputs:', len(amounts), flush=True)

    failures = []
    for minimum_inputs in (82, 112):
        # Even the largest minimum_inputs-1 outputs cannot cover this amount.
        amount = sum(amounts[:minimum_inputs - 1]) + 1
        require(amount < unlocked, 'Insufficient balance for large-spend fixture')
        try:
            integrated = receiver.make_integrated_address(
                standard_address=destination, payment_id='%016x' % minimum_inputs).integrated_address
            res = construct_bounded(sender, 'transfer_split', {
                'destinations': [{'address': integrated, 'amount': amount}]})
            check_batches(res, minimum_inputs)
            require(sum(map(int, res.amount_list)) == amount and
                    all(len(txid) == 64 for txid in res.tx_hash_list),
                    'Large payment amount or response mismatch')
            print('Minimum %d-input payment: PASS' % minimum_inputs, flush=True)
        except Exception as exc:
            failures.append('%d-input payment' % minimum_inputs)
            print('Minimum %d-input payment: FAIL:' % minimum_inputs,
                  failure_summary(exc), flush=True)

    try:
        res = construct_bounded(sender, 'sweep_all', {
            'address': source, 'outputs': 1, 'below_amount': 0})
        require(check_batches(res, len(amounts)) == len(amounts),
                'Sweep did not cover exact mature input inventory')
        require(sum(map(int, res.amount_list)) + sum(map(int, res.fee_list)) == unlocked,
                'Sweep amount and fee reconciliation mismatch')
        print('Consolidation: PASS', flush=True)
    except Exception as exc:
        failures.append('consolidation')
        print('Consolidation: FAIL:', failure_summary(exc), flush=True)

    require(daemon.get_info().tx_pool_size == 0, 'Unexpected transaction relay')
    require(int(sender.get_balance().unlocked_balance) == unlocked,
            'Unexpected wallet spend')
    print('Transactions relayed: NO', flush=True)
    require(not failures, 'Failed large-spend cases: ' + ', '.join(failures))
    if os.environ.get('CRYLO_RINGCT_SETTLEMENT_TEST') == '1':
        settle_disposable(daemon, sender, receiver, source, destination,
                          sum(amounts[:111]) + 1)


if __name__ == '__main__':
    main()
