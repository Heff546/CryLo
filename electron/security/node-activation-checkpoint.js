'use strict';

const { ethers } = require('ethers');

const CHAIN_ID = 5546n;
const ACTIVATION_SECONDS = 72 * 3600;

const NODE_STAKING =
  '0x49a1733c325E1880b3bE3Bb8A2895292BAC653f3';

const ABI = [
  'function activateNode()',
  'function nodeTier(address) view returns (uint8)',
  'function getNodeActivationAt(address,uint64) view returns (uint64,uint64)',
  'event NodeActivationRenewed(address indexed account,uint64 activatedAt,uint64 expiresAt)'
];

const iface = new ethers.Interface(ABI);

function fail(message) {
  throw new Error(
    `Node activation checkpoint: ${message}`
  );
}

function safeSeconds(value, name) {
  const seconds = Number(value);

  if (
    !Number.isSafeInteger(seconds) ||
    seconds < 0
  ) {
    fail(`invalid ${name}`);
  }

  return seconds;
}

// Locate a previously accepted activation without scanning unrelated
// transaction history or submitting a new transaction. Block timestamps
// are nondecreasing; search the exact timestamp range, including ties.
async function findActivationTransaction({
  provider, walletAddress, issuedSeconds, expiresSeconds
}) {
  const owner = ethers.getAddress(walletAddress);
  const issued = safeSeconds(issuedSeconds, 'activation start');
  const expires = safeSeconds(expiresSeconds, 'activation expiry');
  if (expires - issued !== ACTIVATION_SECONDS) {
    fail('invalid activation recovery interval');
  }
  const head = await provider.getBlock('latest');
  if (!head || !Number.isSafeInteger(head.number) || head.number < 0 ||
      safeSeconds(head.timestamp, 'latest block time') < issued) {
    fail('activation block unavailable');
  }
  const timestamps = new Map([[head.number, Number(head.timestamp)]]);
  async function timestamp(number) {
    if (!timestamps.has(number)) {
      const block = await provider.getBlock(number);
      if (!block || block.number !== number) fail('activation search block unavailable');
      timestamps.set(number, safeSeconds(block.timestamp, 'search block time'));
    }
    return timestamps.get(number);
  }
  // Locate the first block at or after a timestamp.
  async function lowerBound(target, low, high) {
    while (low < high) {
      const mid = low + Math.floor((high - low) / 2);
      if (await timestamp(mid) < target) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  // A recent renewal is normally close to the tip. Bracket it first so
  // recovering a quiet testnet does not need a full-chain binary search.
  let low = head.number;
  let step = 1;
  while (low > 0 && await timestamp(low) >= issued) {
    low = Math.max(0, head.number - step);
    step *= 2;
  }
  const first = await lowerBound(issued, low, head.number);
  if (await timestamp(first) !== issued) fail('activation timestamp not found');
  const last = (await lowerBound(issued + 1, first, head.number + 1)) - 1;
  // Some RPCs have strict log range limits. Never perform an unbounded scan.
  if (last < first || last - first >= 256) fail('activation timestamp range unavailable');
  const logs = await provider.getLogs({
    address: NODE_STAKING,
    topics: iface.encodeFilterTopics('NodeActivationRenewed', [owner]),
    fromBlock: first, toBlock: last
  });
  const matches = logs.filter(log => {
    if (log.removed || ethers.getAddress(log.address) !== NODE_STAKING ||
        log.blockNumber < first || log.blockNumber > last) return false;
    const parsed = iface.parseLog(log);
    return parsed?.name === 'NodeActivationRenewed' &&
      ethers.getAddress(parsed.args.account) === owner &&
      Number(parsed.args.activatedAt) === issued &&
      Number(parsed.args.expiresAt) === expires;
  });
  if (matches.length !== 1 ||
      !/^0x[0-9a-fA-F]{64}$/.test(matches[0].transactionHash)) {
    fail('unique existing activation transaction not found');
  }
  return matches[0].transactionHash;
}

async function resolveConfirmedNodeActivation({
  provider: suppliedProvider,
  contract: suppliedContract,
  rpcUrl,
  transactionHash,
  walletAddress,
  expectedTier,
  nodeStaking = NODE_STAKING,
  nowMs = Date.now(),
  minConfirmations = 2
}) {
  if (
    expectedTier !== 'Operator' &&
    expectedTier !== 'Validator'
  ) {
    fail('expected node tier is required');
  }

  if (
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(minConfirmations) ||
    minConfirmations < 2
  ) {
    fail('invalid verification parameters');
  }

  const owner = ethers.getAddress(walletAddress);
  const address = ethers.getAddress(nodeStaking);

  if (address !== ethers.getAddress(NODE_STAKING)) {
    fail('noncanonical NodeStaking contract');
  }

  if (
    typeof transactionHash !== 'string' ||
    !/^0x[0-9a-fA-F]{64}$/.test(transactionHash)
  ) {
    fail('confirmed transaction hash required');
  }

  const provider = suppliedProvider ||
    new ethers.JsonRpcProvider(rpcUrl);

  const contract = suppliedContract ||
    new ethers.Contract(address, ABI, provider);

  const network = await provider.getNetwork();

  if (BigInt(network.chainId) !== CHAIN_ID) {
    fail('wrong Nexus chain');
  }

  const [
    deployedCode,
    receipt,
    transaction,
    latestHeight
  ] = await Promise.all([
    provider.getCode(address),
    provider.getTransactionReceipt(transactionHash),
    provider.getTransaction(transactionHash),
    provider.getBlockNumber()
  ]);

  if (!deployedCode || deployedCode === '0x') {
    fail('NodeStaking contract not deployed');
  }

  if (!receipt || !transaction) {
    fail('transaction not confirmed');
  }

  if (
    Number(receipt.status) !== 1 ||
    !Number.isSafeInteger(receipt.blockNumber) ||
    !Number.isSafeInteger(latestHeight) ||
    latestHeight < receipt.blockNumber
  ) {
    fail('unsuccessful or invalid transaction receipt');
  }

  const confirmations =
    latestHeight - receipt.blockNumber + 1;

  if (confirmations < minConfirmations) {
    fail('insufficient activation confirmations');
  }

  if (
    ethers.getAddress(transaction.from) !== owner ||
    ethers.getAddress(transaction.to) !== address ||
    ethers.getAddress(receipt.to) !== address
  ) {
    fail('activation transaction wallet or contract mismatch');
  }

  if (
    transaction.chainId != null &&
    BigInt(transaction.chainId) !== CHAIN_ID
  ) {
    fail('activation transaction chain mismatch');
  }

  if (
    transaction.data?.toLowerCase() !==
    iface.encodeFunctionData('activateNode', []).toLowerCase()
  ) {
    fail('transaction is not activateNode()');
  }

  const block =
    await provider.getBlock(receipt.blockHash);

  if (
    !block ||
    block.hash?.toLowerCase() !==
      receipt.blockHash?.toLowerCase() ||
    block.number !== receipt.blockNumber
  ) {
    fail('activation block does not match receipt');
  }

  const blockSeconds =
    safeSeconds(block.timestamp, 'block timestamp');

  if (blockSeconds * 1000 > nowMs) {
    fail('activation block is ahead of local clock');
  }

  const matchingEvents = [];

  for (const log of receipt.logs || []) {
    if (
      !log.address ||
      ethers.getAddress(log.address) !== address
    ) {
      continue;
    }

    let parsed;

    try {
      parsed = iface.parseLog({
        topics: log.topics,
        data: log.data
      });
    } catch {
      continue;
    }

    if (
      parsed?.name === 'NodeActivationRenewed' &&
      ethers.getAddress(parsed.args.account) === owner
    ) {
      matchingEvents.push(parsed);
    }
  }

  if (matchingEvents.length !== 1) {
    fail('exactly one wallet activation event required');
  }

  const event = matchingEvents[0];

  const issuedSeconds =
    safeSeconds(event.args.activatedAt, 'activation start');

  const expiresSeconds =
    safeSeconds(event.args.expiresAt, 'activation expiry');

  if (
    issuedSeconds !== blockSeconds ||
    expiresSeconds - issuedSeconds !== ACTIVATION_SECONDS ||
    expiresSeconds * 1000 <= nowMs
  ) {
    fail('activation event does not match 72-hour block checkpoint');
  }

  const expectedTierValue =
    expectedTier === 'Operator' ? 1n : 2n;

  const [tier, atActivation, current] =
    await Promise.all([
      contract.nodeTier(owner),
      contract.getNodeActivationAt(
        owner,
        issuedSeconds
      ),
      contract.getNodeActivationAt(
        owner,
        Math.floor(nowMs / 1000)
      )
    ]);

  if (BigInt(tier) !== expectedTierValue) {
    fail('registered node tier mismatch');
  }

  for (const [name, checkpoint] of [
    ['historical', atActivation],
    ['current', current]
  ]) {
    if (
      safeSeconds(checkpoint[0], `${name} start`) !==
        issuedSeconds ||
      safeSeconds(checkpoint[1], `${name} expiry`) !==
        expiresSeconds
    ) {
      fail(`${name} on-chain activation checkpoint mismatch`);
    }
  }

  return Object.freeze({
    chainId: Number(CHAIN_ID),
    nodeStaking: address,
    walletAddress: owner,
    tier: expectedTier,
    transactionHash,
    blockNumber: receipt.blockNumber,
    confirmations,
    issuedSeconds,
    expiresSeconds,
    issuedAt: new Date(
      issuedSeconds * 1000
    ).toISOString(),
    expiresAt: new Date(
      expiresSeconds * 1000
    ).toISOString()
  });
}

module.exports = Object.freeze({
  NODE_STAKING,
  findActivationTransaction,
  resolveConfirmedNodeActivation
});

