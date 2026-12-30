package network.crylo.miner.testnet;

import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.security.KeyStore;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.security.Signature;
import java.security.spec.ECGenParameterSpec;
import java.nio.charset.StandardCharsets;
import org.json.JSONObject;
import org.json.JSONArray;

/** Only a mining device identity. No wallet addresses or wallet keys are accepted or stored. */
final class DeviceIdentity {
    private static final String ALIAS = "crylo.testnet.mining.device.v1";
    private static String hex(byte[] bytes) {
        StringBuilder s=new StringBuilder();
        for(byte b:bytes) s.append(String.format(java.util.Locale.ROOT,"%02x",b&255));
        return s.toString();
    }
    private static KeyStore store() throws Exception {
        KeyStore k=KeyStore.getInstance("AndroidKeyStore"); k.load(null);
        if(!k.containsAlias(ALIAS)){
            KeyPairGenerator g=KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC,"AndroidKeyStore");
            g.initialize(new KeyGenParameterSpec.Builder(ALIAS,KeyProperties.PURPOSE_SIGN)
                .setAlgorithmParameterSpec(new ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256).build());
            g.generateKeyPair();
        }
        return k;
    }
    private static String id(byte[] der)throws Exception{
        return hex(MessageDigest.getInstance("SHA-256").digest(der));
    }
    static String deviceId()throws Exception{
        return id(store().getCertificate(ALIAS).getPublicKey().getEncoded());
    }
    static String enrollmentRequest()throws Exception{
        byte[] der=store().getCertificate(ALIAS).getPublicKey().getEncoded();
        byte[] nonce=new byte[32];new SecureRandom().nextBytes(nonce);
        return new JSONObject().put("v",1).put("deviceId",id(der))
            .put("devicePublicKey",Base64.encodeToString(der,Base64.NO_WRAP))
            .put("nonce",hex(nonce)).toString();
    }
    static String signLoginChallenge(String challenge)throws Exception{
        if(challenge.length()>512)throw new IllegalArgumentException();
        KeyStore k=store();
        String deviceId=id(k.getCertificate(ALIAS).getPublicKey().getEncoded());
        JSONArray a=new JSONArray(challenge);
        long expires=a.getLong(4),now=System.currentTimeMillis();
        if(a.length()!=5||!"crylo-mobile-mining-login-v1".equals(a.getString(0))
            ||!a.getString(1).matches("[a-f0-9]{64}")||!deviceId.equals(a.getString(2))
            ||!a.getString(3).matches("[a-f0-9]{64}")||expires<now||expires>now+60_000
            ||!a.toString().equals(challenge))throw new IllegalArgumentException();
        Signature s=Signature.getInstance("SHA256withECDSA");
        s.initSign((java.security.PrivateKey)k.getKey(ALIAS,null));
        s.update(challenge.getBytes(StandardCharsets.UTF_8));
        return new JSONObject().put("deviceId",deviceId)
            .put("signature",Base64.encodeToString(s.sign(),Base64.NO_WRAP)).toString();
    }
}
