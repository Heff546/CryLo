package network.crylo.miner.testnet;

import android.app.Activity;
import android.app.ActivityManager;
import android.content.Intent;
import android.text.InputType;
import android.os.Bundle;
import android.widget.*;
import android.graphics.Color;
import android.view.ViewGroup;
import java.io.BufferedReader;
import java.io.InputStreamReader;

public final class MainActivity extends Activity {
    private static final int INK = Color.rgb(230,240,252);
    private static final int MUTED = Color.rgb(155,175,198);
    private static final int ACCENT = Color.rgb(119,223,225);
    private static boolean engineLoaded;
    static {
        try { System.loadLibrary("crylo_mobile"); engineLoaded = true; }
        catch (UnsatisfiedLinkError error) { engineLoaded = false; }
    }
    private native String nativeProbe();
    private Button test;
    private TextView status;
    private boolean running;
    private int dp(int n) { return (int)(n * getResources().getDisplayMetrics().density + 0.5f); }
    private TextView label(String text, int size, int color) {
        TextView v = new TextView(this);
        v.setText(text); v.setTextSize(size); v.setTextColor(color);
        return v;
    }
    private void add(LinearLayout parent, android.view.View child, int space) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(-1, -2);
        lp.topMargin = dp(space);
        parent.addView(child, lp);
    }
    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setStatusBarColor(Color.rgb(11,19,31));
        getWindow().setNavigationBarColor(Color.rgb(11,19,31));
        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.rgb(11,19,31));
        LinearLayout page = new LinearLayout(this);
        page.setOrientation(LinearLayout.VERTICAL);
        page.setPadding(dp(24),dp(36),dp(24),dp(24));
        scroll.addView(page,new ViewGroup.LayoutParams(-1,-2));
        add(page,label("CRYLO",32,ACCENT),0);
        add(page,label("Mobile miner",26,INK),8);
        add(page,label("TESTNET · ENGINE VALIDATION",12,MUTED),8);
        add(page,label("CryLo Proof-of-Work · ARM64",20,INK),32);
        add(page,label("Run a single CryLo proof-of-work hash and compare it with the desktop reference. No mining connection, wallet credentials or background activity.",16,MUTED),8);
        status = label(engineLoaded ? "Ready for device hash verification." : "Native engine unavailable on this device.",16,INK);
        add(page,status,20);
        test = new Button(this);
        test.setText("Verify engine");
        test.setEnabled(engineLoaded);
        test.setOnClickListener(v -> verify());
        add(page,test,14);
        add(page,label("Device enrollment",20,INK),32);
        add(page,label("Generate a public pairing request for the host computer. Your wallet stays on the host; this phone stores only a non-exported Android Keystore mining key.",16,MUTED),8);
        Button pair = new Button(this);
        pair.setText("Share pairing request");
        pair.setOnClickListener(v -> {
            try { share(DeviceIdentity.enrollmentRequest()); }
            catch (Exception error) { status.setText("Device identity could not be created."); }
        });
        add(page,pair,12);
        EditText challenge = new EditText(this);
        challenge.setHint("Host mining challenge");
        challenge.setTextColor(INK);
        challenge.setHintTextColor(MUTED);
        challenge.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        challenge.setSingleLine(true);
        challenge.setSaveEnabled(false);
        add(page,challenge,12);
        Button sign = new Button(this);
        sign.setText("Verify device challenge");
        sign.setOnClickListener(v -> {
            String input=challenge.getText().toString().trim();
            challenge.setText("");
            try { share(DeviceIdentity.signLoginChallenge(input)); }
            catch (Exception error) { status.setText("Invalid or expired mining challenge."); }
        });
        add(page,sign,8);
        add(page,label("Enrollment protocol test only. Live mining connection is not enabled.",14,MUTED),12);
        setContentView(scroll);
    }
    private void share(String message) {
        Intent intent=new Intent(Intent.ACTION_SEND);
        intent.setType("text/plain");
        intent.putExtra(Intent.EXTRA_TEXT,message);
        startActivity(Intent.createChooser(intent,"Share mining device proof"));
    }
    private String expected() throws Exception {
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(getAssets().open("reference-hash.txt"), "UTF-8"))) {
            String line = reader.readLine();
            if (line == null || !line.matches("[0-9a-f]{64}")) throw new IllegalStateException();
            return line;
        }
    }
    private void verify() {
        if (running || !engineLoaded) return;
        ActivityManager.MemoryInfo mem = new ActivityManager.MemoryInfo();
        ((ActivityManager)getSystemService(ACTIVITY_SERVICE)).getMemoryInfo(mem);
        if (mem.lowMemory || mem.availMem < 512L * 1024 * 1024) {
            status.setText("Insufficient free memory for the engine test. Close other apps and retry.");
            return;
        }
        running = true;
        test.setEnabled(false);
        status.setText("Calculating one test hash…");
        new Thread(() -> {
            String result;
            try {
                String actual = nativeProbe();
                result = expected().equals(actual) ? "PASS — Native hash matches CryLo desktop reference.\n\n" + actual :
                    "FAIL — Native hash did not match the CryLo reference.";
            } catch (Throwable e) {
                result = "FAIL — Engine verification could not complete.";
            }
            final String message = result;
            runOnUiThread(() -> {
                running = false;
                if (!isFinishing() && !isDestroyed()) {
                    status.setText(message);
                    test.setEnabled(engineLoaded);
                }
            });
        },"crylo-single-hash-test").start();
    }
}
