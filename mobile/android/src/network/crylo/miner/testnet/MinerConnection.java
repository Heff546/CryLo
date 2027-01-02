package network.crylo.miner.testnet;

import javax.net.ssl.*;
import java.net.*;
import java.io.*;
import java.security.*;
import java.security.cert.X509Certificate;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicBoolean;
import org.json.*;

/** Pinned, private-network mining-only connection. No wallet data in this class. */
final class MinerConnection implements AutoCloseable {
    interface Listener {void update(String state,long hashes,long accepted,long rejected,long height);}
    private static final java.util.concurrent.Semaphore ENGINE=new java.util.concurrent.Semaphore(1);
    private final String host,pin;
    private final int port;
    private final InetSocketAddress tcpEndpoint;
    private final Listener listener;
    private volatile boolean closed=false;
    private volatile SSLSocket socket;
    private volatile MiningJob job;
    private volatile String failureStage="none";
    String failureStage(){return failureStage;}
    private void failure(String stage,Throwable e){
        failureStage=stage+":"+e.getClass().getSimpleName();
        if(e instanceof DeviceIdentity.ChallengeException)failureStage+=":"+e.getMessage();
        android.util.Log.w("CryLoMiner",failureStage);
    }
    private final AtomicLong hashes=new AtomicLong(),accepted=new AtomicLong(),rejected=new AtomicLong();
    private OutputStream out;
    private final AtomicBoolean pendingShare=new AtomicBoolean();
    MinerConnection(String host,int port,String pin,Listener listener){
        this(host,port,pin,listener,false);
    }
    // Package-private instrumentation seam. Production UI always uses the four-argument
    // constructor. Reverse ADB changes TCP routing only, never the TLS peer identity.
    MinerConnection(String host,int port,String pin,Listener listener,boolean emulatorReverse){
        if(!privateIp(host)||port<1024||port>65535||!pin.matches("[a-f0-9]{64}"))throw new IllegalArgumentException("Invalid host configuration");
        if(emulatorReverse&&!"10.0.2.2".equals(host))throw new IllegalArgumentException("Invalid emulator test endpoint");
        this.host=host;this.port=port;this.pin=pin;this.listener=listener;
        this.tcpEndpoint=new InetSocketAddress(emulatorReverse?"127.0.0.1":host,port);
    }
    static boolean privateIp(String s){
        if(!s.matches("(?:[0-9]{1,3}\\.){3}[0-9]{1,3}"))return false;
        String[] a=s.split("\\.");int[] n=new int[4];
        for(int i=0;i<4;i++){n[i]=Integer.parseInt(a[i]);if(n[i]>255||!Integer.toString(n[i]).equals(a[i]))return false;}
        return n[0]==10||n[0]==192&&n[1]==168||n[0]==172&&n[1]>=16&&n[1]<=31;
    }
    static String hex(byte[] a){StringBuilder b=new StringBuilder();for(byte x:a)b.append(String.format(Locale.ROOT,"%02x",x&255));return b.toString();}
    private void update(String state){MiningJob j=job;listener.update(state,hashes.get(),accepted.get(),rejected.get(),j==null?0:j.height);}
    void start(){new Thread(this::readLoop,"crylo-proxy").start();}
    private SSLSocket connect()throws Exception{
        SSLContext ctx=SSLContext.getInstance("TLS");
        ctx.init(null,new TrustManager[]{new X509TrustManager(){
            public X509Certificate[] getAcceptedIssuers(){return new X509Certificate[0];}
            public void checkClientTrusted(X509Certificate[] c,String a)throws java.security.cert.CertificateException{throw new java.security.cert.CertificateException();}
            public void checkServerTrusted(X509Certificate[] c,String a)throws java.security.cert.CertificateException{
                try{
                    if(c==null||c.length==0)throw new SecurityException();
                    c[0].checkValidity();
                    if(!pin.equals(hex(MessageDigest.getInstance("SHA-256").digest(c[0].getEncoded()))))throw new SecurityException();
                }catch(Exception e){throw new java.security.cert.CertificateException("Untrusted host");}
            }
        }},new SecureRandom());
        Socket plain=new Socket();
        try{
            plain.connect(tcpEndpoint,5000);
            SSLSocket s=(SSLSocket)ctx.getSocketFactory().createSocket(plain,host,port,true);
            socket=s;
            if(closed)throw new IOException();
            SSLParameters p=s.getSSLParameters();p.setEndpointIdentificationAlgorithm("HTTPS");s.setSSLParameters(p);
            s.setSoTimeout(10000);s.startHandshake();return s;
        }catch(Exception e){plain.close();throw e;}
    }
    private static JSONObject line(InputStream in)throws Exception{
        ByteArrayOutputStream b=new ByteArrayOutputStream();
        int x;while((x=in.read())!=-1){if(x==10){if(b.size()==0)throw new IOException();return new JSONObject(b.toString("UTF-8"));}if(b.size()>=65536)throw new IOException();b.write(x);}
        throw new EOFException();
    }
    private synchronized void send(JSONObject msg)throws Exception{if(closed)throw new IOException();out.write((msg.toString()+"\n").getBytes(StandardCharsets.UTF_8));out.flush();}
    private void readLoop(){
        String stage="tls";
        try{
            update("Connecting");SSLSocket s=connect();out=s.getOutputStream();
            InputStream in=new BufferedInputStream(s.getInputStream());
            stage="hello";
            send(new JSONObject().put("type","hello").put("deviceId",DeviceIdentity.deviceId()));
            JSONObject c=line(in);if(c.length()!=2||!"challenge".equals(c.getString("type")))throw new IOException();
            String challenge=c.getString("challenge");
            if(!pin.equals(new JSONArray(challenge).getString(1)))throw new SecurityException();
            stage="challenge-sign";
            String sig=new JSONObject(DeviceIdentity.signLoginChallenge(challenge)).getString("signature");
            stage="auth";
            send(new JSONObject().put("type","auth").put("signature",sig));
            s.setSoTimeout(45000); // May wait for the next proxy work allocation.
            JSONObject first=line(in);if(!"job".equals(first.getString("type"))||first.length()!=2)throw new IOException();
            stage="job-parse";
            job=new MiningJob(first.getJSONObject("job"));s.setSoTimeout(130000);
            stage="mining-read";
            update("Mining");new Thread(this::mine,"crylo-pow").start();
            while(!closed){
                JSONObject m=line(in);String type=m.getString("type");
                if(m.length()!=2)throw new IOException();
                if("job".equals(type)){job=new MiningJob(m.getJSONObject("job"));update("Mining");}
                else if("result".equals(type)){
                    if(!pendingShare.compareAndSet(true,false))throw new IOException();
                    if(m.getBoolean("accepted"))accepted.incrementAndGet();else rejected.incrementAndGet();
                    update("Mining");
                }else throw new IOException();
            }
        }catch(Exception e){if(!closed){failure(stage,e);update("Disconnected or authorization rejected");}}
        finally{close();}
    }
    private void mine(){
        boolean acquired=false;long handle=0;String seed="";MiningJob previous=null;long nonce=0,last=0;
        String stage="native-open";
        try{
            ENGINE.acquire();acquired=true;
            while(!closed){
                MiningJob j=job;if(j==null)continue;
                if(!seed.equals(j.seed)){if(handle!=0){PowEngine.close(handle);handle=0;}handle=PowEngine.open(j.seed);if(handle==0)throw new IOException();seed=j.seed;}
                if(previous==null||!previous.id.equals(j.id)||!previous.blob.equals(j.blob)||previous.nonceStart!=j.nonceStart||previous.nonceCount!=j.nonceCount){nonce=0;}previous=j;
                if(nonce>=j.nonceCount){Thread.sleep(100);continue;}
                stage="native-hash";
                String n=j.nonce(nonce++);String h=PowEngine.hash(handle,j.withNonce(n));
                if(!h.matches("[a-f0-9]{64}"))throw new IOException();hashes.incrementAndGet();
                if(!closed&&j==job&&j.qualifies(h)){
                    while(!closed&&j==job&&pendingShare.get())Thread.sleep(20);
                    if(!closed&&j==job&&pendingShare.compareAndSet(false,true))send(new JSONObject().put("type","submit").put("jobId",j.id).put("nonce",n).put("result",h));
                }
                long now=System.nanoTime();if(now-last>1_000_000_000L&&!closed){last=now;update("Mining");}
            }
        }catch(Exception|LinkageError e){if(!closed){failure(stage,e);update("Mining stopped");}close();}
        finally{if(handle!=0)PowEngine.close(handle);if(acquired)ENGINE.release();}
    }
    public void close(){closed=true;SSLSocket s=socket;if(s!=null)try{s.close();}catch(IOException ignored){}}
}
