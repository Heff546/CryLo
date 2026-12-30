#include <jni.h>
#include "probe.h"
#include "pow.h"
static std::string str(JNIEnv* e,jstring s){
    if(!s)throw std::runtime_error("null");
    const char* p=e->GetStringUTFChars(s,nullptr);
    if(!p)throw std::runtime_error("string");
    std::string out(p);e->ReleaseStringUTFChars(s,p);return out;
}
extern "C" JNIEXPORT jstring JNICALL Java_network_crylo_miner_testnet_MainActivity_nativeProbe(JNIEnv* e,jobject){
    try{return e->NewStringUTF(crylo_probe().c_str());}catch(...){return e->NewStringUTF("");}
}
extern "C" JNIEXPORT jlong JNICALL Java_network_crylo_miner_testnet_PowEngine_open(JNIEnv* e,jclass,jstring seed){
    try{return reinterpret_cast<jlong>(new CryloPow(pow_decode(str(e,seed))));}catch(...){return 0;}
}
extern "C" JNIEXPORT jstring JNICALL Java_network_crylo_miner_testnet_PowEngine_hash(JNIEnv* e,jclass,jlong h,jstring blob){
    try{if(!h)return e->NewStringUTF("");return e->NewStringUTF(reinterpret_cast<CryloPow*>(h)->hash(pow_decode(str(e,blob))).c_str());}catch(...){return e->NewStringUTF("");}
}
extern "C" JNIEXPORT void JNICALL Java_network_crylo_miner_testnet_PowEngine_close(JNIEnv*,jclass,jlong h){delete reinterpret_cast<CryloPow*>(h);}
