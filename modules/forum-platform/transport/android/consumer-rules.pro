-keep class com.yuetan.net.Transport {
    native <methods>;
}
-keep class com.yuetan.net.Transport$Call {
    void connected(int,java.lang.String[],java.lang.String,java.lang.String,boolean,byte[]);
    boolean beginExchange();
}
-keep class com.yuetan.net.PlatformTrust { *; }
