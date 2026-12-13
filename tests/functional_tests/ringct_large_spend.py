"""Opt-in regression for native large-input transaction construction.

Run only via the isolated functional_tests_rpc harness. No real wallets,
public network, or relay. The deliberately large synthetic chain may take
considerable CPU time; this is not part of the default RPC test suite.
"""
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


def construct_bounded(wallet, method, params):
    # Explicit preview-only construction. Existing RPC defaults stay unchanged.
    params.update(account_index=0, subaddr_indices=[], priority=0,
                  ring_size=RING_SIZE, unlock_time=0, payment_id='',
                  get_tx_keys=False, do_not_relay=True, get_tx_hex=False,
                  get_tx_metadata=False, max_inputs_per_tx=INPUT_BUDGET)
    return wallet.rpc.send_json_rpc_request(dict(method=method, params=params,
                                                jsonrpc='2.0', id='0'))


def check_batches(res, minimum_inputs):
    groups = [list(g.key_images) for g in res.spent_key_images_list]
    require(len(groups) == len(res.tx_hash_list) == len(res.amount_list) == len(res.fee_list),
            'Batch response lengths mismatch')
    require(len(groups) > 1 and all(0 < len(g) <= INPUT_BUDGET for g in groups),
            'Input budget was not respected')
    images = [ki for group in groups for ki in group]
    require(len(images) >= minimum_inputs and len(set(images)) == len(images),
            'Missing or duplicate transaction inputs')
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
            res = construct_bounded(sender, 'transfer_split', {
                'destinations': [{'address': destination, 'amount': amount}]})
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


if __name__ == '__main__':
    main()
