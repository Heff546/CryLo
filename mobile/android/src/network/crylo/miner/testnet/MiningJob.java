package network.crylo.miner.testnet;
import java.math.BigInteger;
import java.util.Locale;
import org.json.JSONObject;
/** Wire layout and target conversion match the existing CryLoProxy Job implementation. */
final class MiningJob {
    static final BigInteger MAX32=BigInteger.ONE.shiftLeft(32).subtract(BigInteger.ONE);
    static final BigInteger MAX64=BigInteger.ONE.shiftLeft(64).subtract(BigInteger.ONE);
    final String id,seed,blob;
    final BigInteger target;
    final long height,nonceStart,nonceCount;
    MiningJob(JSONObject o)throws Exception{
        if(o.length()!=8||!"rx/wow".equals(o.getString("algo")))throw new IllegalArgumentException();
        id=o.getString("job_id");seed=o.getString("seed_hash").toLowerCase(Locale.ROOT);
        blob=o.getString("blob").toLowerCase(Locale.ROOT);height=o.getLong("height");
        nonceStart=o.getLong("nonce_start");nonceCount=o.getLong("nonce_count");
        String t=o.getString("target");
        if(!id.matches("[A-Za-z0-9_-]{1,128}")||!seed.matches("[a-f0-9]{64}")||!blob.matches("[a-f0-9]{86,4096}")||blob.length()%2!=0||height<0||!t.matches("(?i)([0-9a-f]{8}|[0-9a-f]{16})"))throw new IllegalArgumentException();
        if(nonceStart<0||nonceStart>0xffffffffL||nonceCount<1||nonceCount>1200000L||le(blob.substring(78,86)).longValue()!=nonceStart)throw new IllegalArgumentException("Invalid nonce range");
        BigInteger raw=le(t);
        if(raw.signum()==0)throw new IllegalArgumentException();
        target=t.length()==8?MAX64.divide(MAX32.divide(raw)):raw;
    }
    static BigInteger le(String s){
        StringBuilder b=new StringBuilder();
        for(int i=s.length();i>0;i-=2)b.append(s.substring(i-2,i));
        return new BigInteger(b.toString(),16);
    }
    String nonce(long offset){
        if(offset<0||offset>=nonceCount)throw new IllegalArgumentException("Nonce outside assigned range");
        long n=(nonceStart+offset)&0xffffffffL;
        return String.format(Locale.ROOT,"%02x%02x%02x%02x",n&255,(n>>>8)&255,(n>>>16)&255,(n>>>24)&255);
    }
    String withNonce(String nonce){return blob.substring(0,78)+nonce+blob.substring(86);}
    boolean qualifies(String hash){return hash.matches("[a-f0-9]{64}")&&le(hash.substring(48)).compareTo(target)<0;}
}
