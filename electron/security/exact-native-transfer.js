'use strict';

// The native RPC expects a JSON integer, not a quoted string. Never round an
// atomic amount through Number. Raw JSON is restricted to validated uint64s.
function exactNativeTransferParams(params) {
  if (!Array.isArray(params?.destinations)) return params;
  return {
    ...params,
    destinations: params.destinations.map(destination => {
      if (typeof destination.amount !== 'string') {
        if (!Number.isSafeInteger(destination.amount) || destination.amount <= 0) {
          throw new Error('Unsafe native transfer amount');
        }
        return destination;
      }
      const amount = destination.amount;
      if (!/^[1-9][0-9]*$/.test(amount) || amount.length > 20 ||
          BigInt(amount) > 18446744073709551615n) {
        throw new Error('Invalid native atomic transfer amount');
      }
      if (typeof JSON.rawJSON !== 'function') {
        if (BigInt(amount) > BigInt(Number.MAX_SAFE_INTEGER)) {
          throw new Error('Exact native transfer serialization unavailable');
        }
        return { ...destination, amount: Number(amount) };
      }
      return { ...destination, amount: JSON.rawJSON(amount) };
    })
  };
}
module.exports = { exactNativeTransferParams };
