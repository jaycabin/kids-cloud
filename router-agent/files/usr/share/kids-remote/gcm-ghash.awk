# kids-remote · GHASH (AES-GCM) — POSIX awk, 128-bit GF(2^128) 乘法
# 输入（-v）：h=H hex, a=AAD hex, c=ciphertext hex；输出 GHASH hex。
# 仅用于路由器本地校验 answers_cipher 的 GCM tag（AES-CTR 由 openssl 计算）。
function hxv(c){return index("0123456789abcdef",c)-1}
function unhex(s,arr,   i,n){n=length(s)/2;for(i=0;i<n;i++){arr[i]=hxv(substr(s,2*i+1,1))*16+hxv(substr(s,2*i+2,1))}}
function xor8(a,b,   k,r,aa,bb){r=0;for(k=0;k<8;k++){aa=a%2;bb=b%2;if(aa!=bb)r+=2^k;a=int(a/2);b=int(b/2)}return r}
function shr1(arr,   i,c,v,lsb){lsb=arr[15]%2;c=0;for(i=0;i<16;i++){v=arr[i];arr[i]=int(v/2)+c*128;c=v%2}return lsb}
function mulx(x,h,s,   i,j,bit,res,lsb,idx){for(j=0;j<16;j++){Z[j]=0;V[j]=h[j]}
 for(i=0;i<128;i++){idx=int(i/8);bit=int(x[idx]/(2^(7-(i%8))))%2;
  if(bit){for(res=0;res<16;res++)Z[res]=xor8(Z[res],V[res])}
  lsb=shr1(V);if(lsb){V[0]=xor8(V[0],225)}}
 for(j=0;j<16;j++)s[j]=Z[j]}
function gmul(y,blk,h,   i){for(i=0;i<16;i++)X[i]=xor8(y[i],blk[i]);mulx(X,h,Y)}
function ghash(hh,aa,cc,   n,m,i,j,blk,lenblk,bits){
 unhex(hh,HH); unhex(aa,AD); unhex(cc,CT); n=length(aa)/2; m=length(cc)/2
 for(i=0;i<16;i++)Y[i]=0
 for(i=0;i<n;i+=16){for(j=0;j<16;j++)blk[j]=(i+j<n)?AD[i+j]:0; gmul(Y,blk,HH)}
 for(i=0;i<m;i+=16){for(j=0;j<16;j++)blk[j]=(i+j<m)?CT[i+j]:0; gmul(Y,blk,HH)}
 bits=n*8; for(j=7;j>=0;j--){lenblk[j]=bits%256;bits=int(bits/256)}
 bits=m*8; for(j=15;j>=8;j--){lenblk[j]=bits%256;bits=int(bits/256)}
 gmul(Y,lenblk,HH)
 for(i=0;i<16;i++)printf "%02x",Y[i]
}
BEGIN{ghash(h,a,c)}
