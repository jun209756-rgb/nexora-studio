'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {profileKey,profileMatches}=require('../src/main/browser-identity.cjs');
const {pendingPostCandidates,mediaVerificationCandidates,scanEvidenceSummary,publishedEvidence}=require('../src/main/browser-selectors.cjs');
const {compareImagePixels}=require('../src/main/image-tools.cjs');
const job={target:'777',page:'111'},page={id:'111',url:'https://facebook.com/MyActualPage'};
const old='https://www.facebook.com/groups/777/posts/100/',fresh='https://www.facebook.com/groups/777/posts/101/',other='https://www.facebook.com/groups/888/posts/102/';
const image='https://scontent.fbcdn.net/fixture.png?secret=private-image';
const article=(link,author='https://facebook.com/groups/777/user/111/')=>({authorLinks:[author],postLinks:[link],links:[link],recentPostLinks:[link],images:[image],body:''});
const args={job,page,beforeLinks:[old],caption:''};
test('Group-scoped member profile is recognized without relaxing exact identity checking',()=>{
 assert.deepEqual(profileKey('https://facebook.com/groups/777/user/111/?ref=abc'),{id:'111',slug:''});
 assert.equal(profileMatches('https://facebook.com/groups/777/user/111/',page),true);
 assert.equal(profileMatches('https://facebook.com/groups/777/user/222/',page),false);
 assert.equal(profileKey('https://facebook.com/groups/777/posts/111/'),null);
 assert.equal(profileKey('https://evil.example/groups/777/user/111/'),null);
});
test('Log scenario: retain the newly found group permalink even when author is unknown; never mark it published',()=>{
 const scan={articles:[article(old),article(fresh,'https://facebook.com/groups/777/members/unknown'),article(other)]};
 const candidates=pendingPostCandidates({...args,scan});
 assert.deepEqual(candidates,[{link:fresh,authorMatched:false,mediaCount:1,recent:true}]);
 assert.equal(publishedEvidence({...args,after:scan}).link,'');
 assert.equal(mediaVerificationCandidates({...args,scan}).length,0);
 const details=scanEvidenceSummary({...args,scan});
 assert.equal(details.articleDetails[1].newTargetRoutes[0].id,'101');
 assert.equal(details.articleDetails[1].authorRoutes[0].kind,'unsupported-profile-route');
 assert.doesNotMatch(JSON.stringify(details),/private-image|unknown/);
});
test('Media verification is limited to a fresh, recent, author-matched target and a single image',()=>{
 const scan={articles:[article(old),article(fresh),article(other)]};
 assert.deepEqual(mediaVerificationCandidates({...args,scan}),[{link:fresh,image}]);
 for(const change of [{authorLinks:['https://facebook.com/groups/777/user/222/']},{recentPostLinks:[]},{images:[image,image]},{images:['https://evil.example/image.png']}])assert.equal(mediaVerificationCandidates({...args,scan:{articles:[{...article(fresh),...change}]}}).length,0);
 assert.equal(mediaVerificationCandidates({...args,scan:{...scan,pendingApproval:true}}).length,0);
 assert.equal(pendingPostCandidates({...args,scan:{...scan,pendingApproval:true}}).length,0);
});
function bitmap(seed=0,offset=0,{width=640,height=640,alpha=255,flat=false}={}){
 const b=Buffer.alloc(256*256*4);for(let i=0;i<b.length;i+=4){let v=flat?80:((i/4*13+seed)%200)+20;v=Math.max(0,Math.min(255,v+offset));b[i]=v;b[i+1]=v;b[i+2]=v;b[i+3]=alpha;}
 return {isEmpty:()=>false,getSize:()=>({width,height}),resize:()=>({toBitmap:()=>b})};
}
test('Strict decoded-image comparison matches nearly identical media and rejects changed, cropped, flat or transparent images',()=>{
 assert.equal(compareImagePixels(bitmap(),bitmap(0,2)).matched,true);
 assert.equal(compareImagePixels(bitmap(),bitmap(73)).matched,false);
 assert.equal(compareImagePixels(bitmap(),bitmap(0,0,{width:900})).matched,false);
 assert.equal(compareImagePixels(bitmap(0,0,{flat:true}),bitmap(0,0,{flat:true})).matched,false);
 assert.equal(compareImagePixels(bitmap(),bitmap(0,0,{alpha:100})).matched,false);
});
