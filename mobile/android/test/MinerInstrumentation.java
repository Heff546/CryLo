package network.crylo.miner.testnet;
import android.app.Instrumentation;
import android.os.Bundle;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;
import java.io.InputStream;
import org.json.JSONArray;
import org.json.JSONObject;

public final class MinerInstrumentation extends Instrumentation {
    private Bundle arguments;
    private static String challenge(String pin,String device,String nonce,long expires){
        return new JSONArray().put("crylo-mobile-mining-login-v1").put(pin).put(device).put(nonce).put(expires).toString();
    }
    private static void mustReject(String ch,String id,long now,String reason)throws Exception{
        try{DeviceIdentity.validateLoginChallenge(ch,id,now);}
        catch(DeviceIdentity.ChallengeException e){if(reason.equals(e.getMessage()))return;throw e;}
        throw new IllegalStateException("Challenge accepted: "+reason);
    }
    @Override public void onCreate(Bundle args){super.onCreate(args);arguments=args;start();}
    @Override public void onStart(){
        Bundle result=new Bundle();
        try{
            String mode=arguments.getString("mode");
            if("enroll".equals(mode)){
                result.putString("enrollment",Base64.encodeToString(DeviceIdentity.enrollmentRequest().getBytes(StandardCharsets.UTF_8),Base64.NO_WRAP));
            }else if("mine".equals(mode)){
                String pin=arguments.getString("pin");int port=Integer.parseInt(arguments.getString("port"));
                if(!"adb-reverse".equals(arguments.getString("transport")))throw new IllegalArgumentException("Missing isolated emulator transport");
                String expected;
                try(InputStream in=getTargetContext().getAssets().open("reference-hash.txt")){
                    byte[] bytes=new byte[128];int n=in.read(bytes);
                    expected=new String(bytes,0,n,StandardCharsets.UTF_8).trim();
                }
                long handle=PowEngine.open("01020304"+String.join("",java.util.Collections.nCopies(28,"00")));
                if(handle==0)throw new IllegalStateException("Android native VM initialization failed");
                try{
                    String actual=PowEngine.hash(handle,"4372794c6f01");
                    if(!expected.equals(actual))throw new IllegalStateException("Android native reference hash mismatch");
                    result.putString("nativeHash","PASS");
                }finally{PowEngine.close(handle);}
                String id=DeviceIdentity.deviceId(),nonce=String.join("",java.util.Collections.nCopies(64,"b"));
                long now=System.currentTimeMillis();
                DeviceIdentity.validateLoginChallenge(challenge(pin,id,nonce,now+61_000),id,now);
                mustReject(challenge(pin,id,nonce,now-1),id,now,"expired");
                mustReject(challenge(pin,id,nonce,now+65_001),id,now,"future-clock");
                mustReject(challenge(pin,id,nonce,now+60_000),nonce,now,"binding");
                mustReject(" "+challenge(pin,id,nonce,now+60_000),id,now,"canonical");
                result.putString("challengeValidation","PASS");
                // Exercise real Java nonce encoding including the uint32 wrap.
                MiningJob range=new MiningJob(new JSONObject()
                    .put("blob",String.join("",java.util.Collections.nCopies(39,"00"))+"feffffff"+String.join("",java.util.Collections.nCopies(37,"00")))
                    .put("job_id","range-test").put("target","ffffffffffffffff")
                    .put("algo","rx/wow").put("height",3949)
                    .put("seed_hash",String.join("",java.util.Collections.nCopies(32,"11")))
                    .put("nonce_start",4294967294L).put("nonce_count",4));
                String[] expectedNonces={"feffffff","ffffffff","00000000","01000000"};
                for(int i=0;i<expectedNonces.length;i++){
                    if(!expectedNonces[i].equals(range.nonce(i)))throw new IllegalStateException("Wrong nonce encoding");
                }
                boolean outsideRejected=false;
                try{range.nonce(4);}catch(IllegalArgumentException e){outsideRejected=true;}
                if(!outsideRejected)throw new IllegalStateException("Unallocated nonce accepted");
                result.putString("nonceRange","PASS");
                AtomicReference<String> lastState=new AtomicReference<>("not-started");
                CountDownLatch bad=new CountDownLatch(1);AtomicBoolean badAccepted=new AtomicBoolean();
                String wrong=(pin.startsWith("0")?"1":"0")+pin.substring(1);
                try(MinerConnection c=new MinerConnection("10.0.2.2",port,wrong,(state,h,a,r,height)->{if(a>0||state.equals("Mining"))badAccepted.set(true);if(state.startsWith("Disconnected"))bad.countDown();},true)){
                    c.start();if(!bad.await(20,TimeUnit.SECONDS)||badAccepted.get())throw new IllegalStateException("Wrong certificate accepted");
                    if(!c.failureStage().equals("tls:SSLHandshakeException")&&!c.failureStage().equals("tls:SSLPeerUnverifiedException"))throw new IllegalStateException("Wrong-pin TLS rejection not proven: "+c.failureStage());
                    result.putString("wrongPin","PASS");
                }
                CountDownLatch accepted=new CountDownLatch(1),revoked=new CountDownLatch(1);
                AtomicBoolean hashed=new AtomicBoolean();
                try(MinerConnection c=new MinerConnection("10.0.2.2",port,pin,(state,h,a,r,height)->{
                    lastState.set(state+" hashes="+h+" accepted="+a+" rejected="+r+" height="+height);
                    if(h>0)hashed.set(true);if(a>0&&height==3949)accepted.countDown();if(state.startsWith("Disconnected"))revoked.countDown();
                },true)){
                    c.start();
                    for(int i=0;i<120&&accepted.getCount()!=0&&revoked.getCount()!=0&&!lastState.get().startsWith("Mining stopped");i++)accepted.await(1,TimeUnit.SECONDS);
                    if(accepted.getCount()!=0||!hashed.get())throw new IllegalStateException("No independently verified share: "+lastState.get()+" stage="+c.failureStage());
                    if(!revoked.await(20,TimeUnit.SECONDS))throw new IllegalStateException("Revocation did not disconnect");
                }
                result.putString("result","PASS_ANDROID_HASH_SHARE_PIN_REVOCATION");
            }else throw new IllegalArgumentException("mode");
            finish(-1,result);
        }catch(Throwable e){result.putString("failure",e.toString());finish(0,result);}
    }
}
