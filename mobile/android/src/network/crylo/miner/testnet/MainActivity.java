package network.crylo.miner.testnet;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Intent;
import android.text.InputType;
import android.os.Bundle;
import android.widget.*;
import android.graphics.Color;
import android.view.ViewGroup;
import android.view.WindowManager;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.util.Locale;

public final class MainActivity extends Activity {
    private static final int INK=Color.rgb(230,240,252),MUTED=Color.rgb(155,175,198),ACCENT=Color.rgb(119,223,225);
    private static boolean engineLoaded;
    static { try{System.loadLibrary("crylo_mobile");engineLoaded=true;}catch(UnsatisfiedLinkError e){engineLoaded=false;} }
    private native String nativeProbe();
    private TextView status,rate,counts,chain;
    private Button start,test;
    private EditText address,port,pin;
    private MinerConnection connection;
    private boolean probing;
    private int generation=0;
    private long started;
    private int dp(int n){return(int)(n*getResources().getDisplayMetrics().density+0.5f);}
    private TextView label(String s,int size,int color){TextView v=new TextView(this);v.setText(s);v.setTextSize(size);v.setTextColor(color);return v;}
    private void add(LinearLayout p,android.view.View v,int gap){LinearLayout.LayoutParams lp=new LinearLayout.LayoutParams(-1,-2);lp.topMargin=dp(gap);p.addView(v,lp);}
    private EditText field(String hint,int type){EditText v=new EditText(this);v.setHint(hint);v.setTextColor(INK);v.setHintTextColor(MUTED);v.setInputType(type);v.setSingleLine();v.setSaveEnabled(false);return v;}
    @Override public void onCreate(Bundle b){
        super.onCreate(b);getWindow().setStatusBarColor(Color.rgb(11,19,31));getWindow().setNavigationBarColor(Color.rgb(11,19,31));
        ScrollView scroll=new ScrollView(this);scroll.setBackgroundColor(Color.rgb(11,19,31));
        LinearLayout page=new LinearLayout(this);page.setOrientation(1);page.setPadding(dp(24),dp(24),dp(24),dp(24));scroll.addView(page,new ViewGroup.LayoutParams(-1,-2));
        add(page,label("CRYLO",32,ACCENT),0);add(page,label("Mobile Miner",26,INK),4);add(page,label("LAYER 1 · TESTNET",12,MUTED),4);
        add(page,label("Desktop proxy",20,INK),22);status=label("Disconnected",16,MUTED);add(page,status,4);
        rate=label("0 H/s",38,ACCENT);add(page,rate,18);
        counts=label("Accepted: 0  ·  Rejected: 0  ·  00:00",15,INK);add(page,counts,8);
        chain=label("Daemon height: —  ·  1 CPU thread",14,MUTED);add(page,chain,8);
        address=field("Private host IPv4 address",InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        add(page,address,15);port=field("Host mining port",InputType.TYPE_CLASS_NUMBER);add(page,port,4);
        pin=field("Host certificate SHA-256 fingerprint",InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);add(page,pin,4);
        Button pair=new Button(this);pair.setText("Share device pairing request");pair.setOnClickListener(v->{try{share(DeviceIdentity.enrollmentRequest());}catch(Exception e){status.setText("Device identity unavailable");}});add(page,pair,10);
        add(page,label("Approve this device on your computer. Do not enter a wallet password, seed phrase or address here.",14,MUTED),6);
        start=new Button(this);start.setText("Start mining");start.setEnabled(engineLoaded);start.setOnClickListener(v->{if(connection!=null)stop("Stopped");else begin();});add(page,start,16);
        test=new Button(this);test.setText("Verify engine");test.setEnabled(engineLoaded);test.setOnClickListener(v->verify());add(page,test,8);
        add(page,label("Foreground mining only. Leaving this screen stops mining.",13,MUTED),10);
        setContentView(scroll);
    }
    private boolean memoryReady(){
        ActivityManager.MemoryInfo mem=new ActivityManager.MemoryInfo();((ActivityManager)getSystemService(ACTIVITY_SERVICE)).getMemoryInfo(mem);
        if(mem.lowMemory||mem.availMem<512L*1024*1024){status.setText("Insufficient free memory; close other apps.");return false;}return true;
    }
    private void begin(){
        if(probing||connection!=null||!memoryReady())return;
        try{
            final int g=++generation;started=android.os.SystemClock.elapsedRealtime();
            connection=new MinerConnection(address.getText().toString().trim(),Integer.parseInt(port.getText().toString().trim()),pin.getText().toString().trim().toLowerCase(Locale.ROOT),
                (state,h,a,r,height)->runOnUiThread(()->{
                    if(g!=generation||connection==null||isDestroyed())return;
                    if(state.startsWith("Disconnected")||state.equals("Mining stopped")){stop(state);return;}
                    long sec=Math.max(1,(android.os.SystemClock.elapsedRealtime()-started)/1000);
                    status.setText(state);rate.setText(String.format(Locale.ROOT,"%.1f H/s",h/(double)sec));
                    counts.setText(String.format(Locale.ROOT,"Accepted: %d  ·  Rejected: %d  ·  %02d:%02d",a,r,sec/60,sec%60));
                    chain.setText("Daemon height: "+(height==0?"—":height)+"  ·  1 CPU thread");
                }));
            start.setText("Stop mining");test.setEnabled(false);getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);connection.start();
        }catch(Exception e){stop("Invalid host address, port or fingerprint");}
    }
    private void stop(String state){
        generation++;MinerConnection c=connection;connection=null;if(c!=null)c.close();
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);status.setText(state);rate.setText("0 H/s");start.setText("Start mining");test.setEnabled(engineLoaded&&!probing);
    }
    @Override protected void onPause(){if(connection!=null)stop("Stopped when app left foreground");super.onPause();}
    private void share(String s){Intent i=new Intent(Intent.ACTION_SEND);i.setType("text/plain");i.putExtra(Intent.EXTRA_TEXT,s);startActivity(Intent.createChooser(i,"Share device pairing request"));}
    private void verify(){
        if(probing||connection!=null||!engineLoaded||!memoryReady())return;
        probing=true;start.setEnabled(false);test.setEnabled(false);status.setText("Verifying CryLo engine…");
        new Thread(()->{
            String result="Engine verification failed";
            try(BufferedReader r=new BufferedReader(new InputStreamReader(getAssets().open("reference-hash.txt"),"UTF-8"))){
                String expected=r.readLine();if(expected!=null&&expected.matches("[a-f0-9]{64}")&&expected.equals(nativeProbe()))result="PASS — CryLo engine matches desktop reference";
            }catch(Throwable ignored){}
            final String s=result;runOnUiThread(()->{probing=false;if(!isDestroyed()){status.setText(s);start.setEnabled(engineLoaded);test.setEnabled(engineLoaded);}});
        },"crylo-engine-check").start();
    }
}
