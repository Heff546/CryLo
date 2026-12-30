#include <jni.h>
#include "probe.h"
extern "C" JNIEXPORT jstring JNICALL
Java_network_crylo_miner_testnet_MainActivity_nativeProbe(JNIEnv* env, jobject) {
    try {
        auto hash = crylo_probe();
        return env->NewStringUTF(hash.c_str());
    } catch (...) {
        return env->NewStringUTF("");
    }
}
