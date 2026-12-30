package network.crylo.miner.testnet;
import android.app.Instrumentation;
import android.os.Bundle;
import android.util.Base64;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class MinerInstrumentation extends Instrumentation {
    private Bundle arguments;
    @Override public void onCreate(Bundle args){super.onCreate(args);arguments=args;start();}
    @Override public void onStart(){
        Bundle result=new Bundle();
        try{
            String mode=arguments.getString("mode");
            if("enroll".equals(mode)){
                result.putString("enrollment",Base64.encodeToString(DeviceIdentity.enrollmentRequest().getBytes(StandardCharsets.UTF_8),Base64.NO_WRAP));
            }else if("mine".equals(mode)){
                String pin=arguments.getString("pin");int port=Integer.parseInt(arguments.getString("port"));
                CountDownLatch bad=new CountDownLatch(1);AtomicBoolean badAccepted=new AtomicBoolean();
                String wrong=(pin.startsWith("0")?"1":"0")+pin.substring(1);
                try(MinerConnection c=new MinerConnection("10.0.2.2",port,wrong,(state,h,a,r,height)->{if(a>0||state.equals("Mining"))badAccepted.set(true);if(state.startsWith("Disconnected"))bad.countDown();})){
                    c.start();if(!bad.await(20,TimeUnit.SECONDS)||badAccepted.get())throw new IllegalStateException("Wrong certificate accepted");
                }
                CountDownLatch accepted=new CountDownLatch(1),revoked=new CountDownLatch(1);
                AtomicBoolean hashed=new AtomicBoolean();
                try(MinerConnection c=new MinerConnection("10.0.2.2",port,pin,(state,h,a,r,height)->{
                    if(h>0)hashed.set(true);if(a>0&&height==3949)accepted.countDown();if(state.startsWith("Disconnected"))revoked.countDown();
                })){
                    c.start();
                    if(!accepted.await(120,TimeUnit.SECONDS)||!hashed.get())throw new IllegalStateException("No independently verified share");
                    if(!revoked.await(20,TimeUnit.SECONDS))throw new IllegalStateException("Revocation did not disconnect");
                }
                result.putString("result","PASS_ANDROID_HASH_SHARE_PIN_REVOCATION");
            }else throw new IllegalArgumentException("mode");
            finish(-1,result);
        }catch(Throwable e){result.putString("failure",e.toString());finish(0,result);}
    }
}
