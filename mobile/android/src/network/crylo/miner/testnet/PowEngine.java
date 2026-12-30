package network.crylo.miner.testnet;
/** One cache and light VM per mining worker. No wallet operations. */
final class PowEngine {
    static { System.loadLibrary("crylo_mobile"); }
    static native long open(String seed);
    static native String hash(long handle,String blob);
    static native void close(long handle);
}
