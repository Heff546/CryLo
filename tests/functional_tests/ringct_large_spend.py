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


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def output_count(daemon):
    d = daemon.get_output_distribution([0], 0, 0, cumulative=True).distributions[0]
    return int(d.distribution[-1])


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
            res = sender.transfer([{'address': destination, 'amount': amount}],
                                  ring_size=RING_SIZE, do_not_relay=True,
                                  get_tx_key=False, get_tx_hex=False)
            require(int(res.amount) == amount and int(res.fee) > 0 and
                    len(res.tx_hash) == 64, 'Large payment amount or response mismatch')
            print('Minimum %d-input payment: PASS' % minimum_inputs, flush=True)
        except Exception:
            failures.append('%d-input payment' % minimum_inputs)
            print('Minimum %d-input payment: FAIL' % minimum_inputs, flush=True)

    try:
        res = sender.sweep_all(address=source, ring_size=RING_SIZE,
                               do_not_relay=True, get_tx_keys=False, get_tx_hex=False)
        require(len(res.tx_hash_list) > 0 and
                sum(res.amount_list) + sum(res.fee_list) == unlocked,
                'Sweep amount and fee reconciliation mismatch')
        print('Consolidation: PASS', flush=True)
    except Exception:
        failures.append('consolidation')
        print('Consolidation: FAIL', flush=True)

    require(daemon.get_info().tx_pool_size == 0, 'Unexpected transaction relay')
    require(int(sender.get_balance().unlocked_balance) == unlocked,
            'Unexpected wallet spend')
    print('Transactions relayed: NO', flush=True)
    require(not failures, 'Failed large-spend cases: ' + ', '.join(failures))


if __name__ == '__main__':
    main()
